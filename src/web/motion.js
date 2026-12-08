// z家前端动效与交互增强引擎（v13）：吸顶上下文导航、首次滚动渐显、Apple式悬停菜单、横向滑轨、遮罩展开
// 硬约束：1) 定时刷新（30s总览/20s Muse/60s大屏）绝不重播入场动画且保留横滚位置；2) 完整兼容 prefers-reduced-motion
(() => {
  const mqReduce = matchMedia('(prefers-reduced-motion: reduce)');
  const isReduced = () => mqReduce.matches;

  // 状态记忆：跨定时 innerHTML 重绘保持一致
  const bootedRoutes = new Set();
  const revealedKeys = new Set();
  const railScrollPos = new Map();
  let revealIO = null;
  let stickyProgressEl = null;
  let homeStickyEl = null;
  let lightsPopEl = null;
  let lightsHideTimer = null;
  let stickyBound = false;
  let lastHomeMeta = null;
  let activeHomeSec = '';

  const STAGGER_STEP_MS = 32; // 来源：实测桌面端单排6张KPI卡片32ms步进错峰总延迟控制在160ms内，不拖慢首屏
  const STAGGER_MAX_INDEX = 5; // 来源：总览首排最多6张卡（0-5），限制错峰上限防长列表等待
  const HOVER_OPEN_DELAY_MS = 65; // 来源：防鼠标划过顶栏误触悬停菜单的常规防抖延时
  const HOVER_CLOSE_DELAY_MS = 180; // 来源：鼠标从触发器移向菜单面板时的防断触缓冲延时
  const STICKY_SHOW_SCROLL_Y = 76; // 来源：实测总览首屏标题栏 .gw-head 高度约70px，滚过76px后切入吸顶栏
  const RAIL_OVERFLOW_PX = 3; // 来源：消除亚像素取整误差，横向内容超出3px以上才启用滑轨箭头与渐隐
  const RAIL_DRAG_THRESHOLD_PX = 5; // 来源：常规桌面指针点击容差，水平拖动超过5px再进入拖拽滚动，避免误拦截点击
  const HMENU_EDGE_GAP_PX = 12; // 来源：沿用移动端页面左右安全留白，防止下拉菜单贴边或裁出视口
  const HMENU_PANEL_GAP_PX = 8; // 来源：沿用 mt.css .zj-hmenu-panel top:calc(100% + 8px) 间距
  const HMENU_MIN_HEIGHT_PX = 160; // 来源：至少保证 2-3 个快捷导航项可滚动展示的最小可用高度

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function ensureProgressBar() {
    if (stickyProgressEl) return stickyProgressEl;
    stickyProgressEl = document.createElement('div');
    stickyProgressEl.className = 'zj-scroll-prog';
    stickyProgressEl.setAttribute('aria-hidden', 'true');
    stickyProgressEl.innerHTML = '<i></i>';
    document.body.appendChild(stickyProgressEl);
    return stickyProgressEl;
  }

  function updateScrollState() {
    const y = window.scrollY || document.documentElement.scrollTop || 0;
    const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    document.body.classList.toggle('zj-scrolled', y > 8);

    const prog = ensureProgressBar();
    if (maxScroll > 120 && y > 4) {
      prog.classList.add('on');
      const pct = Math.min(1, Math.max(0, y / maxScroll));
      prog.firstElementChild.style.transform = `scaleX(${pct.toFixed(4)})`;
    } else {
      prog.classList.remove('on');
      prog.firstElementChild.style.transform = 'scaleX(0)';
    }

    // 吸顶工具条（素材库筛选栏、复刻双视角栏）吸顶层级感知
    document.querySelectorAll('.assets-toolbar, .rm-viewbar').forEach(el => {
      const top = el.getBoundingClientRect().top;
      const threshold = window.innerWidth <= 1100 ? 64 : 18; // 来源：手机顶栏高52px+余量，桌面吸顶距顶12px+余量
      el.classList.toggle('is-stuck', y > 24 && top <= threshold);
    });

    // 总览页吸顶上下文栏显示/隐藏与当前分节高亮
    if (homeStickyEl && document.body.dataset.zjPage === 'home') {
      const head = document.querySelector('.gw-head');
      const shouldShow = head ? head.getBoundingClientRect().bottom < 8 : y > STICKY_SHOW_SCROLL_Y;
      homeStickyEl.classList.toggle('is-open', shouldShow);
      if (shouldShow) updateActiveHomeSection();
    }
    // 高速滚动兜底：视口附近未显现的渐显区块及时放行，避免快速拉滚动条出现空白
    const vh = window.innerHeight || 900;
    document.querySelectorAll('.zj-reveal:not(.is-in)').forEach(el => {
      if (el.getBoundingClientRect().top < vh + 60) {
        el.classList.add('is-in');
        if (el.dataset.zjRevKey) revealedKeys.add(el.dataset.zjRevKey);
        revealIO?.unobserve(el);
      }
    });
  }

  function updateActiveHomeSection() {
    if (!homeStickyEl) return;
    const ids = ['sec-todo', 'sec-muse', 'sec-quota', 'sec-newapi', 'sec-machines', 'sec-services', 'sec-roles'];
    const offset = window.innerWidth <= 1100 ? 124 : 96; // 来源：吸顶栏高度+上下留白偏移，匹配视觉进入点
    let cur = ids[0];
    for (const id of ids) {
      const el = document.getElementById(id);
      if (!el) continue;
      if (el.getBoundingClientRect().top <= offset) cur = id;
    }
    if (cur === activeHomeSec) return;
    activeHomeSec = cur;
    homeStickyEl.querySelectorAll('.zj-sb-link').forEach(a => {
      const hit = a.getAttribute('href') === '#' + cur;
      a.classList.toggle('is-active', hit);
      if (hit && window.innerWidth <= 1100) {
        a.scrollIntoView({ block: 'nearest', inline: 'center', behavior: isReduced() ? 'auto' : 'smooth' });
      }
    });
  }

  function bindGlobalScroll() {
    if (stickyBound) return;
    stickyBound = true;
    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        updateScrollState();
      });
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    // 点击页内锚点时给目标分节一个克制的定位微脉冲
    document.addEventListener('click', (e) => {
      const a = e.target.closest && e.target.closest('a[href^="#sec-"]');
      if (!a) return;
      const targetId = a.getAttribute('href').slice(1);
      const target = document.getElementById(targetId);
      if (!target) return;
      e.preventDefault();
      target.scrollIntoView({ behavior: isReduced() ? 'auto' : 'smooth', block: 'start' });
      if (!isReduced()) {
        target.classList.remove('zj-sec-pulse');
        void target.offsetWidth;
        target.classList.add('zj-sec-pulse');
        setTimeout(() => target.classList.remove('zj-sec-pulse'), 1100);
      }
    });
    // 用户点击展开 details 时触发一次遮罩展开（定时刷新还原 open=true 时不触发，防重播）
    document.addEventListener('toggle', (e) => {
      const d = e.target;
      if (!d || d.tagName !== 'DETAILS' || !d.open || isReduced()) return;
      d.classList.remove('zj-mask-pop');
      void d.offsetWidth;
      d.classList.add('zj-mask-pop');
      setTimeout(() => d.classList.remove('zj-mask-pop'), 280);
    }, true);
  }

  // —— 1. 滚动渐显（仅首次，定时刷新绝不重播） ——
  function getRevealIO() {
    if (revealIO) return revealIO;
    revealIO = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const el = entry.target;
        el.classList.add('is-in');
        if (el.dataset.zjRevKey) revealedKeys.add(el.dataset.zjRevKey);
        revealIO.unobserve(el);
      }
    }, { threshold: 0.04, rootMargin: '0px 0px 64px 0px' });
    return revealIO;
  }

  function applyScrollReveal(root, routeKey, isRefresh) {
    if (!root) return;
    const alreadyBooted = isRefresh || bootedRoutes.has(routeKey);
    // 刷新态：抑制 CSS 柱状图等既有 keyframe 重播，确保 30s/20s/60s 刷新零闪烁
    root.classList.toggle('zj-no-replay', alreadyBooted);
    bootedRoutes.add(routeKey);
  }

  // —— 2. 悬停菜单（Hover Menu）：支持桌面悬停延迟防抖 + 键盘/移动端点击 ——
  function fitMenuPanel(wrap, panel) {
    panel.style.left = '';
    panel.style.right = '';
    panel.style.maxHeight = '';
    panel.style.overflowY = '';
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const wr = wrap.getBoundingClientRect();
    const alignRight = panel.classList.contains('align-right');
    const pw = Math.min(panel.offsetWidth || 272, Math.max(0, vw - HMENU_EDGE_GAP_PX * 2));
    // 水平方向钳位进视口安全区，避免窄屏或换行后按钮靠左时 align-right 面板向左溢出屏幕
    let leftInView = alignRight ? (wr.right - pw) : wr.left;
    leftInView = Math.max(HMENU_EDGE_GAP_PX, Math.min(leftInView, vw - pw - HMENU_EDGE_GAP_PX));
    panel.style.left = `${Math.round(leftInView - wr.left)}px`;
    panel.style.right = 'auto';
    // 竖向受限时（如手机短屏）留出底部固定导航栏高度并启用菜单内部滚动
    const navEl = document.querySelector('.nav');
    const navRect = navEl && getComputedStyle(navEl).position === 'fixed' ? navEl.getBoundingClientRect() : null;
    const bottomReserved = navRect && navRect.height > 0 ? navRect.height + HMENU_EDGE_GAP_PX : HMENU_EDGE_GAP_PX;
    const availH = vh - (wr.bottom + HMENU_PANEL_GAP_PX) - bottomReserved;
    if (availH >= HMENU_MIN_HEIGHT_PX && panel.scrollHeight > availH) {
      panel.style.maxHeight = `${Math.floor(availH)}px`;
      panel.style.overflowY = 'auto';
    }
  }

  function initHoverMenus(scope = document) {
    scope.querySelectorAll('[data-zj-hmenu]').forEach(wrap => {
      if (wrap.dataset.zjHmBound) return;
      wrap.dataset.zjHmBound = '1';
      const trigger = wrap.querySelector('[data-zj-hmenu-btn]');
      const panel = wrap.querySelector('.zj-hmenu-panel');
      if (!trigger || !panel) return;

      let openTimer = null;
      let closeTimer = null;
      const setOpen = (on) => {
        clearTimeout(openTimer);
        clearTimeout(closeTimer);
        if (on) fitMenuPanel(wrap, panel);
        wrap.classList.toggle('is-open', on);
        trigger.setAttribute('aria-expanded', on ? 'true' : 'false');
      };

      if (wrap.classList.contains('is-open')) fitMenuPanel(wrap, panel);

      const canHover = matchMedia('(hover: hover) and (pointer: fine)').matches;
      if (canHover) {
        wrap.addEventListener('mouseenter', () => {
          clearTimeout(closeTimer);
          openTimer = setTimeout(() => setOpen(true), HOVER_OPEN_DELAY_MS);
        });
        wrap.addEventListener('mouseleave', () => {
          clearTimeout(openTimer);
          closeTimer = setTimeout(() => setOpen(false), HOVER_CLOSE_DELAY_MS);
        });
      }

      trigger.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const next = !wrap.classList.contains('is-open');
        // 关闭同页其他悬停菜单
        document.querySelectorAll('[data-zj-hmenu].is-open').forEach(other => {
          if (other !== wrap) {
            other.classList.remove('is-open');
            other.querySelector('[data-zj-hmenu-btn]')?.setAttribute('aria-expanded', 'false');
          }
        });
        setOpen(next);
      });

      panel.addEventListener('click', (e) => {
        if (e.target.closest('a')) setOpen(false);
      });
    });
  }

  window.addEventListener('resize', () => {
    document.querySelectorAll('[data-zj-hmenu].is-open').forEach(wrap => {
      const panel = wrap.querySelector('.zj-hmenu-panel');
      if (panel) fitMenuPanel(wrap, panel);
    });
  }, { passive: true });

  // 点击空白处或按 Esc 关闭悬停菜单
  document.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('[data-zj-hmenu]')) return;
    document.querySelectorAll('[data-zj-hmenu].is-open').forEach(w => {
      w.classList.remove('is-open');
      w.querySelector('[data-zj-hmenu-btn]')?.setAttribute('aria-expanded', 'false');
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    document.querySelectorAll('[data-zj-hmenu].is-open').forEach(w => {
      w.classList.remove('is-open');
      w.querySelector('[data-zj-hmenu-btn]')?.setAttribute('aria-expanded', 'false');
    });
  });

  // 左侧栏底部状态灯悬停诊断卡片（桌面端悬停平滑滑出，完整显示被截断的状态文字+快捷入口）
  function bindSidebarLightsHover() {
    if (window.innerWidth <= 1100 || !matchMedia('(hover: hover)').matches) return;
    const lights = document.querySelector('.top .lights');
    if (!lights || lights.dataset.zjLightsBound) return;
    lights.dataset.zjLightsBound = '1';

    if (!lightsPopEl) {
      lightsPopEl = document.createElement('div');
      lightsPopEl.className = 'zj-lights-pop';
      lightsPopEl.setAttribute('role', 'dialog');
      lightsPopEl.setAttribute('aria-label', '系统运行状态详情');
      document.body.appendChild(lightsPopEl);
      lightsPopEl.addEventListener('mouseenter', () => clearTimeout(lightsHideTimer));
      lightsPopEl.addEventListener('mouseleave', () => {
        lightsHideTimer = setTimeout(() => lightsPopEl.classList.remove('is-open'), HOVER_CLOSE_DELAY_MS);
      });
    }

    const showPop = () => {
      clearTimeout(lightsHideTimer);
      const items = [...lights.querySelectorAll('.light')].map(el => {
        const cls = el.classList.contains('bad') ? 'bad' : el.classList.contains('warn') ? 'warn' : 'ok';
        const txt = el.getAttribute('title') || el.textContent.trim();
        return `<div class="zj-lp-row ${cls}"><i></i><span>${esc(txt)}</span></div>`;
      }).join('');
      if (!items) return;
      lightsPopEl.innerHTML = `<div class="zj-lp-head"><b>实时运行灯</b><span>悬停快览</span></div><div class="zj-lp-list">${items}</div><div class="zj-lp-foot"><a href="/p#/system">系统体检与登录 ›</a><a href="/">内容大屏 ›</a></div>`;
      const r = lights.getBoundingClientRect();
      lightsPopEl.style.left = `${Math.round(r.right + 14)}px`;
      lightsPopEl.style.bottom = `${Math.max(14, Math.round(window.innerHeight - r.bottom))}px`;
      lightsPopEl.classList.add('is-open');
    };

    lights.addEventListener('mouseenter', () => {
      clearTimeout(lightsHideTimer);
      lightsHideTimer = setTimeout(showPop, HOVER_OPEN_DELAY_MS);
    });
    lights.addEventListener('mouseleave', () => {
      clearTimeout(lightsHideTimer);
      lightsHideTimer = setTimeout(() => lightsPopEl.classList.remove('is-open'), HOVER_CLOSE_DELAY_MS);
    });
  }

  // —— 3. 横向滚动滑轨（带边缘渐隐 mask、左右圆钮切换、刷新位置记忆、可选鼠标拖拽滚动） ——
  function snapshotRails(root = document) {
    root.querySelectorAll('[data-zj-rail]').forEach(track => {
      const id = track.dataset.zjRail;
      if (id) railScrollPos.set(id, track.scrollLeft);
    });
  }

  function resetRail(railId) {
    if (railId) railScrollPos.delete(railId);
  }

  function bindDragRail(track, onScrollSync) {
    let dragState = null;
    let suppressNextClick = false;

    const endDrag = () => {
      if (!dragState) return;
      const { active, pointerId } = dragState;
      dragState = null;
      track.classList.remove('is-dragging');
      if (active) {
        try { if (pointerId != null && track.hasPointerCapture?.(pointerId)) track.releasePointerCapture(pointerId); } catch {}
        onScrollSync();
        setTimeout(() => { suppressNextClick = false; }, 0);
      }
    };

    track.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || (e.pointerType && e.pointerType !== 'mouse')) return;
      if (track.scrollWidth <= track.clientWidth + RAIL_OVERFLOW_PX) return;
      if (e.target.closest && e.target.closest('a,button,input,select,textarea,label')) return;
      dragState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startScrollLeft: track.scrollLeft,
        active: false,
      };
    });

    track.addEventListener('pointermove', (e) => {
      if (!dragState) return;
      const dx = e.clientX - dragState.startX;
      if (!dragState.active) {
        if (Math.abs(dx) <= RAIL_DRAG_THRESHOLD_PX) return;
        dragState.active = true;
        suppressNextClick = true;
        track.classList.add('is-dragging');
        try { track.setPointerCapture?.(dragState.pointerId); } catch {}
      }
      track.scrollLeft = dragState.startScrollLeft - dx;
    });

    track.addEventListener('pointerup', endDrag);
    track.addEventListener('pointercancel', endDrag);
    track.addEventListener('mouseleave', () => {
      if (dragState && (!track.hasPointerCapture || !track.hasPointerCapture(dragState.pointerId))) endDrag();
    });
    track.addEventListener('dragstart', (e) => { if (dragState) e.preventDefault(); });
    track.addEventListener('click', (e) => {
      if (!suppressNextClick) return;
      e.preventDefault();
      e.stopPropagation();
      suppressNextClick = false;
    }, true);
  }

  function initRails(root = document) {
    root.querySelectorAll('[data-zj-rail]').forEach(track => {
      const railId = track.dataset.zjRail;
      if (railId && railScrollPos.has(railId)) {
        track.scrollLeft = railScrollPos.get(railId);
      }
      if (track.dataset.zjRailBound) return;
      track.dataset.zjRailBound = '1';

      // 外套一个定位壳，用来挂左右悬浮圆钮与边缘渐隐态
      let shell = track.parentElement;
      if (!shell || !shell.classList.contains('zj-rail-shell')) {
        shell = document.createElement('div');
        shell.className = 'zj-rail-shell';
        track.parentNode.insertBefore(shell, track);
        shell.appendChild(track);
      }

      const prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.className = 'zj-rail-nav prev';
      prevBtn.setAttribute('aria-label', '向左滚动');
      prevBtn.innerHTML = '‹';

      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'zj-rail-nav next';
      nextBtn.setAttribute('aria-label', '向右滚动');
      nextBtn.innerHTML = '›';

      shell.appendChild(prevBtn);
      shell.appendChild(nextBtn);

      const syncEdges = () => {
        const max = track.scrollWidth - track.clientWidth;
        const overflow = max > RAIL_OVERFLOW_PX;
        shell.classList.toggle('is-overflow', overflow);
        if (track.hasAttribute('data-zj-drag-rail')) track.classList.toggle('is-draggable', overflow);
        const left = track.scrollLeft > RAIL_OVERFLOW_PX;
        const right = overflow && track.scrollLeft < max - RAIL_OVERFLOW_PX;
        shell.classList.toggle('has-left', left);
        shell.classList.toggle('has-right', right);
        prevBtn.disabled = !left;
        nextBtn.disabled = !right;
        if (railId) railScrollPos.set(railId, track.scrollLeft);
      };

      const stepScroll = (dir) => {
        const card = track.firstElementChild;
        const step = Math.max(240, (card ? card.getBoundingClientRect().width + 14 : track.clientWidth * 0.72)); // 来源：按单张卡片宽度+间距步进
        track.scrollBy({ left: dir * step, behavior: isReduced() ? 'auto' : 'smooth' });
      };

      if (track.hasAttribute('data-zj-drag-rail')) bindDragRail(track, syncEdges);
      prevBtn.addEventListener('click', (e) => { e.stopPropagation(); stepScroll(-1); });
      nextBtn.addEventListener('click', (e) => { e.stopPropagation(); stepScroll(1); });
      track.addEventListener('scroll', syncEdges, { passive: true });
      if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(syncEdges);
        ro.observe(track);
      }
      requestAnimationFrame(syncEdges);
    });
  }

  // —— 4. 总览页常驻 Apple 风格吸顶上下文栏 + 悬停快捷菜单 ——
  function buildQuickMenuHTML(meta) {
    const ext = [];
    if (meta?.bothouseUrl) ext.push({ href: '/go/bothouse', label: '打开 bothouse', sub: '管理全部 AI 对话与工作区', ext: true, badge: '常用' });
    if (meta?.newapiUrl) ext.push({ href: meta.newapiUrl, label: '中转站后台', sub: '查看渠道、日志与盈利诊断', ext: true });
    if (meta?.inspirationUrl) ext.push({ href: meta.inspirationUrl, label: '灵感收藏箱', sub: 'Karakeep 收藏链接与素材', ext: true });
    if (meta?.nezhaUrl) ext.push({ href: meta.nezhaUrl, label: '服务器监控面板', sub: '查看节点负载、网络与流量', ext: true });

    const nav = [
      { href: '/', label: '内容大屏', sub: '矩阵分组、Muse 5号与粉丝走势' },
      { href: '/p#/remake', label: '自动复刻', sub: '跟踪八环节进度与提修改意见' },
      { href: '/assets', label: '媒体素材库', sub: '成片叠堆预览、标已看与定稿' },
      { href: '/study', label: '学业看板', sub: '作业提交追踪、考试时间与学习笔记' },
      { href: '/p#/system', label: '系统与平台登录', sub: '平台体检、账号配置与集成' },
    ];

    const renderItem = (it) => `<a class="zj-hm-item" href="${esc(it.href)}"${it.ext ? ' target="_blank" rel="noopener"' : ''}>
      <span class="zj-hm-tx"><b>${esc(it.label)}${it.badge ? `<em>${esc(it.badge)}</em>` : ''}</b><small>${esc(it.sub)}</small></span>
      <span class="zj-hm-ar">${it.ext ? '↗' : '›'}</span>
    </a>`;

    return `${ext.length ? `<div class="zj-hm-grp"><div class="zj-hm-cap">外部工作台</div>${ext.map(renderItem).join('')}</div>` : ''}
      <div class="zj-hm-grp"><div class="zj-hm-cap">站内直达</div>${nav.map(renderItem).join('')}</div>`;
  }

  function syncHomeSticky(meta) {
    document.body.dataset.zjPage = 'home';
    lastHomeMeta = meta || lastHomeMeta || {};
    if (!homeStickyEl) {
      homeStickyEl = document.createElement('div');
      homeStickyEl.className = 'zj-sticky-bar';
      homeStickyEl.setAttribute('role', 'navigation');
      homeStickyEl.setAttribute('aria-label', '总览吸顶导航');
      document.body.appendChild(homeStickyEl);
    }

    const wasMenuOpen = homeStickyEl.querySelector('[data-zj-hmenu]')?.classList.contains('is-open');
    const sections = [
      ['sec-todo', '要你动手', meta.todoCount || 0],
      ['sec-muse', 'Muse', meta.museRunning || 0],
      ['sec-quota', '额度', 0],
      ['sec-newapi', '中转站', meta.newapiAlerts || 0],
      ['sec-machines', '机器', 0],
      ['sec-services', '服务', meta.svcBad || 0],
      ['sec-roles', '角色', 0],
    ];

    const isRefreshing = !!meta.refreshing;
    const refreshIcon = '<span class="gw-refresh-ic" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg></span>';

    homeStickyEl.innerHTML = `
      <a class="zj-sb-brand" href="#app" title="回到顶部">
        <img src="/static/zjia-logo.svg" alt="">
        <span>总览</span>
        <i class="zj-sb-dot ${meta.todoCount > 0 || meta.svcBad > 0 || meta.newapiAlerts > 0 ? 'warn' : 'ok'}"></i>
      </a>
      <div class="zj-sb-nav">
        ${sections.map(([id, label, badge]) => `<a class="zj-sb-link${activeHomeSec === id ? ' is-active' : ''}" href="#${id}">${label}${badge > 0 ? `<em class="${id === 'sec-services' || id === 'sec-newapi' ? 'bad' : ''}">${badge}</em>` : ''}</a>`).join('')}
      </div>
      <button type="button" class="btn sm gw-refresh-btn zj-sb-refresh${isRefreshing ? ' is-loading' : ''}" data-home-refresh${isRefreshing ? ' disabled aria-busy="true"' : ''} title="绕过短缓存强制刷新总览与中转站数据">${refreshIcon}<span>${isRefreshing ? '刷新中…' : '刷新'}</span></button>
      <div class="zj-hmenu${wasMenuOpen ? ' is-open' : ''}" data-zj-hmenu>
        <button type="button" class="btn sm zj-hmenu-btn" data-zj-hmenu-btn aria-expanded="${wasMenuOpen ? 'true' : 'false'}">快捷入口 ▾</button>
        <div class="zj-hmenu-panel align-right">${buildQuickMenuHTML(meta)}</div>
      </div>`;

    initHoverMenus(homeStickyEl);
    updateScrollState();
  }

  // —— 5. 统一增强入口 ——
  function enhance(root, opts = {}) {
    const routeKey = opts.routeKey || location.pathname;
    const isRefresh = !!opts.isRefresh;
    bindGlobalScroll();
    applyScrollReveal(root, routeKey, isRefresh);
    initHoverMenus(root || document);
    initRails(root || document);
    bindSidebarLightsHover();
    requestAnimationFrame(updateScrollState);
  }

  window.zjMotion = {
    enhance,
    snapshotRails,
    resetRail,
    syncHomeSticky,
    buildQuickMenuHTML,
    initHoverMenus,
    initRails,
    isReduced,
    // 供自动化测试核对状态
    _state: () => ({ booted: [...bootedRoutes], revealedCount: revealedKeys.size }),
  };

  document.addEventListener('DOMContentLoaded', () => {
    bindGlobalScroll();
    updateScrollState();
  });
})();
