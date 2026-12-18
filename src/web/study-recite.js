/* 考前极简速背卡独立面板（支持 CSC5036 与 DDA5001 多课程命名空间隔离） */
(function initStudyRecite(global) {
  const STORAGE_KEY = 'zjia.study.recite.v1';
  const DDA5001_STORAGE_KEY = 'zjia.study.recite.dda5001.v1';

  const GROUPS = [
    { id: 'all', label: '全部' },
    { id: 'core12', label: '12核心' },
    { id: 'compare9', label: '9组对比' },
    { id: 'sample', label: '样卷 Q1–Q5' },
    { id: 'sampleExt', label: '样卷延伸' },
    { id: 'vocab', label: '考题高频词' },
    { id: 'ppt', label: 'L02–L17' },
    { id: 'calc', label: '计算/公式', filter: (it) => !!it.isCalc },
  ];

  const DDA5001_GROUPS = [
    { id: 'all', label: '全部' },
    { id: 'template', label: '大题骨架' },
    { id: 'calc', label: '计算推导' },
    { id: 'judge', label: '判断句' },
    { id: 'vocab', label: '高频词' },
  ];

  const DDA5001_PITFALLS = [
    { bad: 'Adam 混用', good: 'decoupled weight decay outside √(v_k+ε)', note: 'Q2b/c' },
    { bad: 'M_ij=0 (j>i)', good: '0 (j<=i), -∞ (j>i)', note: 'Q4b pre-softmax' },
    { bad: 'test error', good: 'solid gray "model complexity"', note: 'Q3b(2)' },
  ];

  /** @type {Array<{id:string,group:string,isCalc?:boolean,badge:string,source?:string,topic:string,question:string,enAnswer:string,formula?:string,steps?:string[],zhNote?:string}>} */
  const DDA5001_ITEMS = [
    {
      id: 'D-T01', group: 'template', isCalc: true, badge: 'Q2(a) · 4分', source: '样卷考过 · Q2(a)', topic: '目标函数求导',
      question: 'Q2(a) [4pt]: Gradient $\\nabla J(\\theta)$ of $\\frac{1}{n}\\sum\\log(1+e^{-y_i \\theta^\\top x_i}) + \\frac{\\lambda}{2}\\|\\theta\\|_2^2$',
      enAnswer: '**$\\nabla J(\\theta) = -\\frac{1}{n}\\sum\\frac{y_i e^{-y_i\\theta^\\top x_i}}{1+e^{-y_i\\theta^\\top x_i}} x_i +$ ==$\\lambda\\theta$==**',
      steps: [
        'Chain rule [3 pts]: Let $z_i = y_i(\\theta^\\top x_i)$; $\\frac{d}{dz_i}\\log(1+e^{-z_i}) = \\frac{-e^{-z_i}}{1+e^{-z_i}}$, $\\nabla_\\theta z_i = y_i x_i$.',
        'L2 term [1 pt]: $\\nabla_\\theta(\\frac{\\lambda}{2}\\|\\theta\\|_2^2) = \\lambda\\theta$ (结果必须为 $d$ 维列向量).',
      ],
    },
    {
      id: 'D-T02', group: 'template', isCalc: true, badge: 'Q2(b) · 4分', source: '样卷考过 · Q2(b)', topic: 'AdaGrad & AdamW',
      question: 'Q2(b) [4pt]: AdaGrad & AdamW update rules ($\\theta_k, g_k, m_k, v_k$)',
      enAnswer: '**AdaGrad**: $\\theta_{k+1}=\\theta_k-\\mu_k g_k/$ ==$\\sqrt{\\sum g_t^2}$==\n**AdamW**: $\\theta_{k+1}=\\theta_k-\\mu_k m_k/\\sqrt{v_k+\\epsilon}$ ==$-\\mu_k\\lambda\\theta_{k-1}$==',
      steps: [
        'AdaGrad [2 pts]: component-wise, sum $t=1\\dots k$ of $g_t^2$ ($+\\epsilon$ acceptable).',
        'AdamW [1+1 pts]: decoupled weight decay $-\\mu_k\\lambda\\theta_{k-1}$ MUST stay outside adaptive denominator.',
      ],
    },
    {
      id: 'D-T03', group: 'template', badge: 'Q2(c) · 4分', source: '样卷考过 · Q2(c)', topic: '优化器选型对比',
      question: 'Q2(c) [4pt]: Deep net ($n=10^7$) + proper L2 + fast: Adam / AdamW / SGD?',
      enAnswer: '**2) AdamW**. ==Decouples weight decay== → ==proper L2== (Adam couples w/ adaptive LR). **SGD** ==converges slower==.',
      steps: [
        '1 pt: Choose 2) AdamW.',
        '2 pts: Unlike Adam (couples L2 with adaptive learning rate), AdamW decouples weight decay → proper L2 regularization.',
        '1 pt: SGD converges slower in large-scale deep networks.',
      ],
    },
    {
      id: 'D-T04', group: 'template', badge: 'Q3(a) · 6分', source: '样卷考过 · Q3(a)', topic: '样本量与学习曲线',
      question: 'Q3(a) [6pt]: Sample size $n \\to n\' \\gg n$: $Er_{in}$, $Er_{out}$, gap & $d_{VC}^*$ shift?',
      enAnswer: '1. **$Er_{in}$**: ==slightly upwards==; **$Er_{out}$**: ==downwards==; ==gap narrows==.\n2. **$d_{VC}^*$**: ==shifts right (increases)== → ==reduce bias without overfitting==.',
      steps: [
        '1+1+1 pts: Harder to fit more points perfectly ($Er_{in}$ slightly upwards); lower variance ($Er_{out}$ downwards); gap narrows.',
        '3 pts: Larger $n$ supports more complex model to reduce bias without overfitting as quickly.',
      ],
    },
    {
      id: 'D-T05', group: 'template', isCalc: true, badge: 'Q3(b) · 6分', source: '样卷考过 · Q3(b)', topic: 'VC 泛化界与读图',
      question: 'Q3(b) [6pt]: VC bound in Big-O & Figure 1 curve for $\\Omega(n, d_{VC}, \\delta)$',
      enAnswer: '**$Er_{out}(f) \\le Er_{in}(f) + O(\\sqrt{(d_{VC}\\log n\\log(1/\\delta))/n})$**\nCurve: ==solid gray line labeled "model complexity"==',
      steps: [
        '4 pts: With prob $\\ge 1-\\delta$; $1/\\sqrt{n}$ (2pt) + $d_{VC}$ in $\\sqrt{\\cdot}$ (1pt) + $\\log(1/\\delta)$ (1pt); omitting $\\log n$ OK.',
        '2 pts: Exact Figure 1 label "model complexity" (NOT black test error curve).',
      ],
    },
    {
      id: 'D-T06', group: 'template', isCalc: true, badge: 'Q4(a) · 5分', source: '样卷考过 · Q4(a)', topic: 'Attention 公式与 Scale',
      question: 'Q4(a) [5pt]: Scaled Dot-Product Attention $Y$ & role of $1/\\sqrt{d_k}$',
      enAnswer: '**$Y =$ ==$\\operatorname{softmax}(QK^\\top / \\sqrt{d_k})V$==**\nPrevents ==softmax saturation== (==tiny gradients==) & ==stabilizes training==.',
      steps: [
        '3 pts: row-wise $\\operatorname{softmax}(QK^\\top / \\sqrt{d_k})V$.',
        '2 pts: Large $d_k$ makes $\\operatorname{Var}(q^\\top k)=d_k \\to$ saturation & tiny gradients; scaling keeps variance $\\approx 1$.',
      ],
    },
    {
      id: 'D-T07', group: 'template', isCalc: true, badge: 'Q4(b) · 4分', source: '样卷考过 · Q4(b)', topic: 'Causal Mask',
      question: 'Q4(b) [4pt]: Why Causal Mask in LLMs & matrix $M_{ij}^{\\text{causal}}$',
      enAnswer: '==Processed in parallel== → blocks ==future tokens== (cheating/leakage).\n**$M_{ij}^{\\text{causal}} = 0\\ (j\\le i),\\ -\\infty\\ (j>i)$**',
      steps: [
        '2 pts: Token $t$ depends only on $\\le t$; parallel training leaks future targets without mask.',
        '2 pts: Added before softmax so $\\exp(-\\infty) = 0$.',
      ],
    },
    {
      id: 'D-T08', group: 'template', isCalc: true, badge: 'Q4(c) · 4分', source: '样卷考过 · Q4(c)', topic: 'MHA 矩阵维度',
      question: 'Q4(c) [4pt]: MHA $d=512$, $H=8$, $d_v=d_k=d/H$: shapes of $W_h^{(q)}$ & $W^{(o)}$?',
      enAnswer: '**$W_h^{(q)}$**: ==$512\\times 64$== ($d_k = 512/8$)\n**$W^{(o)}$**: ==$512\\times 512$== ($8\\times 64 \\to 512$)',
      steps: [
        '2 pts: $Q_h = X W_h^{(q)}$ maps $\\mathbb{R}^{512} \\to \\mathbb{R}^{64} \\Rightarrow 512 \\times 64$.',
        '2 pts: Concat $H=8$ heads ($n\\times 512$) $\\times W^{(o)} \\to n\\times 512 \\Rightarrow 512 \\times 512$.',
      ],
    },
    {
      id: 'D-T09', group: 'template', isCalc: true, badge: 'Q4(d) · 5分', source: '样卷考过 · Q4(d)', topic: 'Attention 复杂度',
      question: 'Q4(d) [5pt]: Self-Attention compute & storage complexity ($n, d$)',
      enAnswer: 'Compute: **==$O(n^2 d)$==** | Memory: **==$O(n^2)$==** ($n\\times n$ attention matrix)',
      steps: [
        '3 pts: $QK^\\top$ is $(n\\times d)(d\\times n)$ and $\\text{Attn}\\cdot V$ is $(n\\times n)(n\\times d) \\Rightarrow O(n^2 d)$.',
        '2 pts: Storing $n\\times n$ score/weight matrix $S = QK^\\top \\Rightarrow O(n^2)$ (not KV Cache).',
      ],
    },
    {
      id: 'D-T10', group: 'template', isCalc: true, badge: 'Q4(e) · 3分', source: '样卷考过 · Q4(e)', topic: 'LM Head 维度与模型',
      question: 'Q4(e) [3pt]: $Z \\in \\mathbb{R}^{(n+1)\\times d}$: shape of $W^{\\text{lm}}$ & last-layer ML model?',
      enAnswer: '**$W^{\\text{lm}}$**: ==$d\\times V$== | Model: ==Multi-class Logistic Regression== (linear + softmax)',
      steps: [
        '2 pts: $Z W^{\\text{lm}} \\in \\mathbb{R}^{(n+1)\\times V}$ (vocab size $V$) $\\Rightarrow d \\times V$.',
        '1 pt: Linear layer followed by softmax = Multi-class Logistic Regression.',
      ],
    },
    {
      id: 'D-C01', group: 'calc', isCalc: true, badge: '显存心算', source: '样卷考过 · Q1(n)', topic: '混合精度显存',
      question: 'Mixed precision + AdamW on $M$ billion params: GPU memory?',
      enAnswer: 'FP16 ($2M$) + master ($4M$) + grad ($4M$) + AdamW ($8M$) = **==18M GB==**',
      steps: [
        '$1\\text{B}$ params $\\times\\ b$ bytes = $b\\cdot M$ GB (FP16=$2$B, FP32=$4$B, AdamW $m,v$=$8$B).',
        'Pure FP32 AdamW = $16M$ GB; FP16 inference = $2M$ GB + KV cache.',
      ],
    },
    {
      id: 'D-C02', group: 'calc', isCalc: true, badge: '闭式解', source: '样卷外补充 · HW1 P1(c)/P2（样卷 Q1(b) 仅考 λ>0 唯一性）', topic: 'OLS / Ridge',
      question: 'Ridge solution of $\\frac{1}{2}\\|X\\theta-y\\|_2^2 + \\frac{\\lambda}{2}\\|\\theta\\|_2^2$ & OLS unique cond',
      enAnswer: '**$\\theta_{\\text{Ridge}} = (X^\\top X + \\lambda I)^{-1} X^\\top y$**\n$\\lambda=0$ unique iff $X$ has ==full column rank==.',
      steps: [
        '$\\nabla L(\\theta) = X^\\top X\\theta - X^\\top y + \\lambda\\theta = 0 \\Rightarrow (X^\\top X + \\lambda I)\\theta = X^\\top y$.',
        '$\\lambda=0$: full column rank $\\Rightarrow X^\\top X$ invertible $\\Rightarrow \\theta_{\\text{OLS}} = (X^\\top X)^{-1} X^\\top y$.',
      ],
    },
    {
      id: 'D-C03', group: 'calc', isCalc: true, badge: 'MLE推导', source: '样卷外补充 · HW1 P3(a)', topic: 'Gaussian/Laplace MLE',
      question: 'Gaussian vs Laplace noise in MLE gives which loss?',
      enAnswer: '**Gaussian $N(0,\\sigma^2)$** $\\Rightarrow$ min L2 $\\|X\\theta-y\\|_2^2$\n**Laplace$(0,b)$** $\\Rightarrow$ min L1 $\\|X\\theta-y\\|_1$',
      steps: [
        'Maximize log-likelihood $\\ell(\\theta) = \\sum\\log p(y_i - \\theta^\\top x_i)$.',
        'Gaussian exponent $-(y_i-\\theta^\\top x_i)^2/(2\\sigma^2) \\to$ L2; Laplace $-|y_i-\\theta^\\top x_i|/b \\to$ L1.',
      ],
    },
    {
      id: 'D-C04', group: 'calc', isCalc: true, badge: '2步求导', source: '样卷外补充 · HW2 P2(a)', topic: 'Softmax + CE 梯度',
      question: '$z = \\Theta^\\top x$, $q = \\operatorname{softmax}(z)$, one-hot $p$: $\\nabla_z H(p,q)$ & $\\nabla_\\Theta H$',
      enAnswer: '**$\\nabla_z H(p,q) =$ ==$q - p$==**\n**$\\nabla_\\Theta H =$ ==$x(q - p)^\\top$==** ($+\\lambda\\Theta$ if L2)',
      steps: [
        '$\\partial q_j/\\partial z_k = q_k(\\mathbf{1}_{j=k} - q_j)$ and $\\sum p_j = 1 \\to$ cross terms cancel $\\to q - p$.',
        'Chain rule on $z = \\Theta^\\top x \\in \\mathbb{R}^K$ gives $x(q-p)^\\top \\in \\mathbb{R}^{d\\times K}$.',
      ],
    },
    {
      id: 'D-C05', group: 'calc', isCalc: true, badge: '反向传播', source: '样卷外补充 · Week 9 p14–21（样卷 Q1(j) 仅考前向缓存判断）', topic: '2层网络 Backprop',
      question: '$a_1=\\sigma(W_1 x+b_1)$, $\\hat{y}=W_2 a_1+b_2$: gradients of $W_2, b_2, W_1, b_1$',
      enAnswer: '$\\delta_2=\\nabla_{\\hat{y}}l$, **$\\nabla_{W_2}l=$ ==$\\delta_2 a_1^\\top$==**\n$\\delta_1=$ ==$(W_2^\\top\\delta_2)\\odot\\sigma\'(z_1)$==, **$\\nabla_{W_1}l=$ ==$\\delta_1 x^\\top$==**',
      steps: [
        'Cache forward $a_1$, $z_1$ for backprop.',
        'Bias grads: $\\nabla_{b_2}l = \\delta_2$, $\\nabla_{b_1}l = \\delta_1$.',
      ],
    },
    {
      id: 'D-C06', group: 'calc', isCalc: true, badge: 'Hoeffding', source: '样卷外补充 · Week 3（样卷 Q1(c) 仅考 √log|H| 比例）', topic: '有限假设空间界',
      question: 'Finite $|H|$ bound $\\epsilon$ & whether $|H| \\to |H|^2$ doubles $\\epsilon$',
      enAnswer: '**$\\epsilon=\\sqrt{(\\log|H|+\\log(2/\\delta))/(2n)}$** $\\propto$ ==$\\sqrt{\\log|H|}$==\n$|H|\\to|H|^2$ does NOT double $\\epsilon$.',
      steps: [
        'Union Bound: $2|H|\\exp(-2n\\epsilon^2) = \\delta \\Rightarrow$ solve for $\\epsilon$.',
        'Outer $\\sqrt{\\cdot}$ and additive $\\log(2/\\delta)$ prevent $\\epsilon$ from doubling.',
      ],
    },
    {
      id: 'D-C07', group: 'calc', isCalc: true, badge: '手算k=2', source: '样卷外补充 · Week 10/Review（样卷 Q2(b) 考更新式）', topic: 'AdaGrad 第2步',
      question: 'AdaGrad step at $k=2$ ($g_1=3$, $g_2=4$, $\\mu_2=1$)',
      enAnswer: 'Accumulate $\\sum g_t^2 = 3^2+4^2 = 25 \\Rightarrow$ step $= 1\\cdot 4 /$ ==$\\sqrt{25}$== $=$ **$0.8$**',
      steps: ['$\\theta_3 = \\theta_2 - \\mu_2 g_2 / \\sqrt{g_1^2 + g_2^2}$ (NEVER drop history $g_1^2$).'],
    },
    {
      id: 'D-C08', group: 'calc', isCalc: true, badge: 'KV Cache', source: '样卷外补充 · Week 13 p7 GQA（样卷 Q4(d) 考单次 Attention 复杂度）', topic: 'KV Cache & GQA',
      question: 'Autoregressive $n$ tokens: no-cache vs KV Cache compute & GQA shape',
      enAnswer: 'Total compute: **$O(n^3 d)$** $\\to$ **==$O(n^2 d)$==** w/ KV Cache\n**GQA**: K/V width **==$H_{\\text{kv}} d_k$==**',
      steps: [
        'No cache recomputes $K,V$ every step: $\\sum t^2 d = O(n^3 d)$; cached: $\\sum t d = O(n^2 d)$.',
        'FP16 KV bytes $= 4 b L n H_{\\text{kv}} d_h$.',
      ],
    },
    {
      id: 'D-C09', group: 'calc', isCalc: true, badge: 'PCA/k-means', source: '样卷考过 · Q1(h)(i)（目标与判定）', topic: 'PCA & k-means 样卷判定',
      question: 'Centered PCA objectives ($X\\in\\mathbb{R}^{d\\times n}$) & k-means vs $\\min_{B,C}\\|X-BC\\|_F^2$',
      enAnswer: '**PCA**: $\\max\\mathrm{tr}(A^\\top SA)\\Leftrightarrow\\min\\|X-A\\Theta\\|_F^2$ ($A^\\top A=I$)\n**k-means**: $C$ ==one-hot cols== $\\Rightarrow\\ge$ unconstrained.',
      steps: [
        'PCA ($S=XX^\\top$, cols $x_i$): Q1(h) (1) $\\min\\sum\\|x_i-AA^\\top x_i\\|_2^2$, (2) $\\max\\mathrm{tr}(A^\\top SA)$, (4) $\\min\\|X-A\\Theta\\|_F^2$ are equiv.',
        'k-means Q1(i): $B$ = cluster centers, each column of $C$ must be ==one-hot== (not free real matrix); dropping constraint gives $\\le$ optimal value.',
      ],
    },
    {
      id: 'D-C10', group: 'calc', isCalc: true, badge: 'VC 维', source: '样卷外补充 · Week 14 Review p12 / Week 3 p43–44', topic: '线性分类器 VC 维',
      question: 'VC dimension $d_{VC}$ of linear classifier in $\\mathbb{R}^d$ (with vs without intercept $\\theta_0$)?',
      enAnswer: 'With intercept: **$d_{VC}=$ ==$d+1$==** | No intercept ($\\theta_0=0$): **$d_{VC}=d$**',
      steps: [
        'General linear hyperplane $\\operatorname{sign}(\\theta_0 + \\theta^\\top x)$ in $\\mathbb{R}^d$ has $d+1$ params and shatters $d+1$ affinely independent points.',
        'Through origin ($\\theta_0=0$) leaves $d$ free params $\\Rightarrow d_{VC} = d$ (e.g. $d=2$: with intercept shatters $3$ pts; through origin shatters $2$).',
      ],
    },
    {
      id: 'D-C11', group: 'calc', isCalc: true, badge: 'PCA 公式', source: '样卷外补充 · Week 14 Review p23（样卷 Q1(h) 仅选等价目标）', topic: 'PCA 坐标与重构',
      question: 'PCA ($x_i\\in\\mathbb{R}^d$ cols): centering, $S$, $A=[u_1,\\dots,u_k]$, coordinates $\\theta_i$ & recon?',
      enAnswer: 'Center $x_i\\leftarrow x_i-\\mu$, $S=XX^\\top$\n**Coords**: $\\theta_i=$ ==$A^\\top x_i$== | **Recon**: $A\\theta_i=$ ==$AA^\\top x_i$==',
      steps: [
        'Sample scatter $S = \\sum_{i=1}^n x_i x_i^\\top = XX^\\top = U\\Lambda U^\\top$ ($X=[x_1,\\dots,x_n]\\in\\mathbb{R}^{d\\times n}$); $A=[u_1,\\dots,u_k]\\in\\mathbb{R}^{d\\times k}$ top-$k$ eigenvectors, $A^\\top A = I_k$.',
        'Centered recon: $\\hat{x}_i = AA^\\top x_i = A\\theta_i$ (min $\\sum_{i=1}^n \\|x_i - AA^\\top x_i\\|_2^2 = \\|X - AA^\\top X\\|_F^2$). Uncentered original recon adds mean back: $\\hat{x}_{\\text{orig}} = \\mu + AA^\\top(x_{\\text{orig}} - \\mu)$.',
      ],
    },
    {
      id: 'D-C12', group: 'calc', isCalc: true, badge: 'k-means 更新', source: '样卷外补充 · Week 14 Review p24（样卷 Q1(i) 仅考矩阵分解判错）', topic: 'k-means 目标与迭代',
      question: 'k-means: objective $W(C)$ & alternating updates for $m_j^{(t+1)}$ and $C^{(t+1)}(i)$?',
      enAnswer: '$W(C)=\\sum_{j=1}^k\\sum_{C(i)=j}\\|x_i-\\mu_j\\|_2^2$\n$m_j^{(t+1)}=\\frac{1}{|I_j^{(t)}|}\\sum_{i\\in I_j^{(t)}} x_i$, $C^{(t+1)}(i)\\in\\arg\\min_j\\|x_i-m_j^{(t+1)}\\|_2^2$',
      steps: [
        'Partitions $n$ samples into $k$ nonempty clusters $I_j = \\{i: C(i)=j\\}$ minimizing within-cluster squared Euclidean distance.',
        'Step 1 fixes $C^{(t)}$ and updates centroid $m_j^{(t+1)}$ to cluster mean; Step 2 fixes $m_j^{(t+1)}$ and assigns each $x_i$ to nearest centroid.',
      ],
    },
    {
      id: 'D-C13', group: 'calc', isCalc: true, badge: 'Muon 对比', source: '样卷外补充 · Week 14 Review p28–29', topic: 'Muon 更新与 Adam 区别',
      question: 'Muon update ($W_k\\in\\mathbb{R}^{p\\times q}$, $\\mathrm{NS}_5$), Muon vs Adam & Lecture 10 recipe?',
      enAnswer: '$M_k=\\beta M_{k-1}+G_k$, $O_k=\\mathrm{NS}_5(B_k)$, ==$W_{k+1}=W_k-\\mu_k\\sqrt{\\max(1,p/q)}O_k$==\nMuon ==orthog matrix==; Adam ==per-coord==.',
      steps: [
        'Grad $G_k = \\nabla_W L_{B_k}(\\theta_k)$, $M_0 = 0$; $B_k = M_k$ (ordinary) or $G_k + \\beta M_k$ (Nesterov); $\\mathrm{NS}_5$ approximates orthogonal polar factor.',
        'Scale factor $S_k = \\sqrt{\\max(1, p/q)}O_k$ adjusts step size for rectangular $p\\times q$ hidden matrices.',
        'Lecture 10 recipe: Muon for hidden-layer weights ($W\\in\\mathbb{R}^{p\\times q}$); AdamW for embeddings, output head, biases, and normalization.',
      ],
    },
    {
      id: 'D-J01', group: 'judge', badge: '判断句', source: '样卷考过 · Q1(a)', topic: 'Perceptron 收敛',
      question: 'When does Perceptron converge to zero training error?',
      enAnswer: 'Iff data is ==linearly separable== ($\\le (R/\\gamma)^2$ mistakes).',
    },
    {
      id: 'D-J02', group: 'judge', badge: '判断句', source: '样卷考过 · Q1(b)', topic: '唯一全局最优解',
      question: 'Why Ridge / L2-LogReg always have unique solution vs OLS?',
      enAnswer: '$\\lambda>0$ makes convex loss ==strongly convex== ⇒ ==unique global minimum==.\nOLS needs ==full column rank==.',
    },
    {
      id: 'D-J03', group: 'judge', badge: '判断句', source: '样卷考过 · Q1(d)', topic: '逻辑回归判别',
      question: 'Test classification rule for $y \\in \\{-1, +1\\}$ logistic regression?',
      enAnswer: '**$\\operatorname{sign}(\\hat{\\theta}^\\top x)$**: ==$+1$ if $\\hat{\\theta}^\\top x > 0$==, ==$-1$ if $< 0$==.',
    },
    {
      id: 'D-J04', group: 'judge', badge: '判断句', source: '样卷考过 · Q1(e)(k)', topic: 'AGD / SGD / LR调度',
      question: 'Nesterov vs Momentum? Why constant-LR SGD fails?',
      enAnswer: '**Nesterov**: gradient at ==lookahead point== ($\\theta_k + \\beta v_k$).\n**Const-LR SGD**: ==fluctuates around minimum== (needs decay).',
    },
    {
      id: 'D-J05', group: 'judge', badge: '判断句', source: '样卷考过 · Q1(f)(g)', topic: '过拟合与调参',
      question: 'Overfitting causes, L2 bias effect & tuning split?',
      enAnswer: 'Causes: small $n$, high $d_{VC}$, noisy labels. L2 raises ==bias==.\nTune on ==validation set== (avoid ==test set leakage==).',
    },
    {
      id: 'D-J06', group: 'judge', badge: '判断句', source: '样卷考过 · Q1(l)', topic: 'Attention & Norm',
      question: 'Self-Attn $y_i$ only $x_i$? Shared heads? LayerNorm learnable params?',
      enAnswer: '1. $y_i$ uses ==all context==.\n2. MHA uses ==separate projections==.\n3. LayerNorm ==has learnable== $\\gamma, \\beta$.',
    },
    {
      id: 'D-J07', group: 'judge', badge: '判断句', source: '样卷考过 · Q1(m)(o)', topic: '分词与后训练',
      question: 'LLM tokenization, SFT loss, DPO, GRPO, $\\text{pass}@k$?',
      enAnswer: 'Uses ==subword (BPE)==; SFT = ==same CE loss== + loss mask.\n**DPO** skips RM; **GRPO** group-normalizes; **pass@k = $1-(1-p)^k$**.',
      steps: ['GRPO: $A_i = (r_i - \\text{mean}(r)) / \\text{std}(r)$ ($0$ grad if equal reward); Q1(m) picks None of the above.'],
    },
    {
      id: 'D-V01', group: 'vocab', badge: '高频词', source: '样卷考过 · Q1(b) / Q2(a)', topic: '矩阵与凸性',
      question: '「满列秩 / 可逆 / 强凸 / 唯一全局极小」英文词',
      enAnswer: '==full column rank== | ==invertible== | ==strongly convex== | ==unique global minimum==',
    },
    {
      id: 'D-V02', group: 'vocab', badge: '高频词', source: '样卷考过 · Q2(b)(c)', topic: '优化器原词',
      question: 'Q2(b)(c) 原词：解耦衰减 / 自适应LR / 正则 / 收敛慢',
      enAnswer: '==decoupled weight decay== | ==adaptive learning rate== | ==proper L2 regularization== | ==converges slower==',
    },
    {
      id: 'D-V03', group: 'vocab', badge: '高频词', source: '样卷考过 · Q3(a)(b)', topic: 'VC 曲线原词',
      question: 'Q3(a)(b) 偏移方向与图1标签原词',
      enAnswer: '==shifts slightly upwards / downwards / to the right== | ==generalization gap narrows==\n==solid gray line labeled "model complexity"== | ==reduce bias without overfitting==',
    },
    {
      id: 'D-V04', group: 'vocab', badge: '高频词', source: '样卷考过 · Q4(a)(b)', topic: 'Attention 原词',
      question: 'Q4(a)(b) Scale 与 Mask 原词',
      enAnswer: '==softmax saturation== | ==tiny gradients== | ==stabilizes gradients==\n==processed in parallel== | ==attend to future tokens== (leakage)',
    },
    {
      id: 'D-V05', group: 'vocab', badge: '高频词', source: '样卷考过 · Q1(n)(o) / Q4(b)(e)', topic: 'LLM 工程词',
      question: 'causal vs loss mask / LM Head 模型 / FP32 备份',
      enAnswer: '==causal mask== ($0/-\\infty$ attn) vs ==loss mask== (SFT prompt)\n==Multi-class Logistic Regression== | ==FP32 master weights==',
    },
    {
      id: 'D-V06', group: 'vocab', badge: '高频词', source: '样卷外补充 · 答题连接模板（自编）', topic: '5组连接短语',
      question: '推导/对比/概率界万能极简开头',
      enAnswer: '==Let $z_i = \\dots$== | ==By the chain rule,== | ==Combining both terms gives==\n==Unlike $X$, $Y\\dots$== | ==With probability at least $1-\\delta$,==',
    },
  ];

  const PITFALLS = [
    { bad: 'prove', good: 'ensure / reduce / improve', note: '机理词' },
    { bad: 'cwind/avalible', good: 'cwnd / available', note: '拼写' },
    { bad: '混流控拥塞', good: "WIN=receiver's; cwnd=network", note: 'Q1b' },
  ];

  /** @type {Array<{id:string,group:string,isCalc?:boolean,badge:string,topic:string,question:string,enAnswer:string,formula?:string,steps?:string[],zhNote?:string}>} */
  const ITEMS = [
    // ==================== 分组 A：12 道核心简答 ====================
    {
      id: 'A01', group: 'core12', badge: '核心 #01', topic: 'L04–L05 流控 vs 拥塞控制',
      question: 'TCP flow control vs congestion control?',
      enAnswer: "**Flow control**: match ==receiver's capacity== (WIN).\n**Congestion control**: match ==network capacity== (cwnd).",
    },
    {
      id: 'A02', group: 'core12', badge: '核心 #02', topic: 'L03 TCP 三次握手',
      question: 'Why 3-way handshake instead of 2-way?',
      enAnswer: 'Old SYN may open a false session; 3-way checks ==sequence numbers (ISN)== so client ==rejects old packets==.',
      steps: ['白话：SYN 是建连请求包，ISN 是初始序列号；三次握手核对双方序列号，防止延迟旧包误建连接。'],
    },
    {
      id: 'A03', group: 'core12', badge: '核心 #03', topic: 'L09 Chord 一致性哈希',
      question: 'Why Chord hashes keys and node IPs with same hash?',
      enAnswer: '==Same hash function== maps nodes and keys onto the ==same ring==, giving ==load balance== and minimal movement.',
    },
    {
      id: 'A04', group: 'core12', badge: '核心 #04', topic: 'L12 RPC 语义',
      question: 'Why payment RPC needs at-most-once over at-least-once?',
      enAnswer: 'Avoid ==charging twice== if an ACK is lost; **at-most-once** caches replies by ==request ID (xid)==.',
    },
    {
      id: 'A05', group: 'core12', isCalc: true, badge: '核心 #05', topic: 'L10 Dynamo Quorum',
      question: 'Dynamo N=3, W=1, R=1 trade-off?',
      enAnswer: 'R+W <= N (no overlap): ==fast and available==, but may read ==stale data== or lose writes.',
      steps: ['Strong consistency needs R + W > N (1+1 <= 3 fails).'],
    },
    {
      id: 'A06', group: 'core12', badge: '核心 #06', topic: 'L14 Lamport vs Vector Clock',
      question: 'Why Vector Clocks detect concurrency vs Lamport?',
      enAnswer: 'Lamport only gives a→b ⇒ C(a)<C(b).\nVector gives **a→b ⇔ VC(a)<VC(b)** (incomparable ⇒ ==concurrent==).',
      steps: ['白话：Lamport 只能单向推（时间戳小不一定有因果）；Vector 双向充要，两向量互不大于即为并发。'],
    },
    {
      id: 'A07', group: 'core12', badge: '核心 #07', topic: 'L07 IP 沙漏模型',
      question: 'Why IP is Hourglass "waist" & its drawback?',
      enAnswer: 'All applications and link layers share ==one IP layer==; drawback: ==hard to upgrade==.',
    },
    {
      id: 'A08', group: 'core12', badge: '核心 #08', topic: 'L05 TCP Reno 拥塞恢复',
      question: 'TCP Reno cwnd on Timeout vs 3 Duplicate ACKs?',
      enAnswer: 'Both set **ssthresh = cwnd/2**.\nTimeout → ==cwnd = 1==; 3 duplicate ACKs → ==cwnd = cwnd/2== (Fast Recovery).',
    },
    {
      id: 'A09', group: 'core12', badge: '核心 #09', topic: 'L06 listenfd vs connfd',
      question: 'Socket listenfd vs connfd?',
      enAnswer: '**listenfd** accepts incoming connections; **connfd** (returned by accept) ==serves one client==.',
    },
    {
      id: 'A10', group: 'core12', badge: '核心 #10', topic: 'L13 GFS 64 MB 大块',
      question: 'Why GFS uses 64 MB chunks instead of 4 KB?',
      enAnswer: 'Reduces ==Master metadata requests== and ==disk seeks== for higher throughput.',
    },
    {
      id: 'A11', group: 'core12', badge: '核心 #11', topic: 'L10 Sloppy Quorum & Hinted Handoff',
      question: 'Role of Sloppy Quorum & Hinted Handoff in Dynamo?',
      enAnswer: 'Keep writes available: **Sloppy Quorum** writes to ==any N live nodes==; **Hinted Handoff** replays data on recovery.',
      steps: ['白话：目标节点宕机时先写给别的活节点并记下提示（Sloppy Quorum），等原节点恢复后再把数据回传（Hinted Handoff）。'],
    },
    {
      id: 'A12', group: 'core12', isCalc: true, badge: '核心 #12', topic: 'L17 Ring-AllReduce vs PS',
      question: 'Why Ring-AllReduce scales better than Parameter Server (M parameters, N GPUs)?',
      enAnswer: '**Ring-AllReduce**: ==~2M per GPU== (independent of N).\n**Parameter Server**: server handles ==2NM== (bottleneck).',
      steps: [
        '白话：Ring 分 Reduce-Scatter + AllGather 两步，每卡收发各传 (N-1)/N·M ≈ M，合计 ~2M 与卡数无关；PS 单台服务器扛 N 卡全部 2NM 流量。',
        'Non-pipelined Tree latency scales as 2M log(N)/B; Ring chunks M/N → 2M/B.',
      ],
    },

    // ==================== 分组 B：9 组高频区别 ====================
    {
      id: 'B01', group: 'compare9', badge: '对比 #01', topic: 'L07 DHCP & DORA',
      question: 'How new host gets IP at boot (DHCP & DORA)?',
      enAnswer: 'Broadcast (**255.255.255.255**) at boot: ==DORA: Discover -> Offer -> Request -> ACK== to obtain an IP.',
      steps: [
        '白话：新机广播找 DHCP（Discover）→ 服务器报价（Offer）→ 选定申请（Request）→ 确认分配（ACK）；样卷 Q1(c) 只答广播+Offer 简化版即可得分。',
        'Assigns IP, subnet mask, gateway, DNS + lease time.',
        '样卷原句：DHCP allows automatically configuring IP addresses at bootstrap. The node can send broadcast messages that delivered to all nodes. After receiving the request, DHCP server offers an address to it.',
      ],
    },
    {
      id: 'B02', group: 'compare9', badge: '对比 #02', topic: 'L03–L04 TCP vs UDP',
      question: 'TCP vs UDP difference & use cases?',
      enAnswer: '**TCP**: reliable, ordered delivery (email).\n**UDP**: fast, tolerates packet loss (live video).',
    },
    {
      id: 'B03', group: 'compare9', isCalc: true, badge: '对比 #03', topic: 'L04 GBN vs SR',
      question: 'Go-Back-N vs Selective Repeat?',
      enAnswer: '**Go-Back-N**: discards out-of-order packets, resends from lost (N_seq >= W+1).\n**Selective Repeat**: buffers, resends ==lost packet only== (N_seq >= 2W).',
      steps: ['Go-Back-N max window 2^k - 1 (1 timer); Selective Repeat max window 2^(k-1) (per-packet timer).'],
    },
    {
      id: 'B04', group: 'compare9', badge: '对比 #04', topic: 'L07–L11 四协议一句话',
      question: 'DHCP vs ARP vs NAT vs DNS?',
      enAnswer: '**DHCP**: assign IP at boot | **ARP**: IP to MAC (LAN)\n**NAT**: private to public IP | **DNS**: domain name to IP',
      steps: ['白话：开机先 DHCP 拿 IP；局域网发帧靠 ARP 查 MAC；出外网靠 NAT 换公网 IP；访问域名靠 DNS 查 IP。'],
    },
    {
      id: 'B05', group: 'compare9', badge: '对比 #05', topic: 'L08 Link-State vs Distance Vector',
      question: 'Link-State (Dijkstra) vs Distance Vector (Bellman-Ford)?',
      enAnswer: '**Link-State**: floods link states for full map (Dijkstra).\n**Distance Vector**: shares distance vectors with neighbors (==count-to-infinity==).',
    },
    {
      id: 'B06', group: 'compare9', badge: '对比 #06', topic: 'L09 P2P 三代演进',
      question: 'Compare Napster, Gnutella, BitTorrent?',
      enAnswer: '**Napster**: ==centralized database== (single point of failure) | **Gnutella**: ==query flooding==\n**BitTorrent**: chunked download + ==tit-for-tat==',
    },
    {
      id: 'B07', group: 'compare9', badge: '对比 #07', topic: 'L10/L13 HDFS vs Dynamo',
      question: 'Compare GFS/HDFS vs Amazon Dynamo?',
      enAnswer: '**GFS/HDFS**: write-once/append, ==streaming batch== reads.\n**Dynamo**: ==low-latency, high-availability== ==sub-second reads/writes==.',
      steps: ['白话：HDFS 适合大文件一次写入追加、高吞吐批处理；Dynamo 适合高可用、亚秒级低延迟读写（交互式 KV 查询）。'],
    },
    {
      id: 'B08', group: 'compare9', badge: '对比 #08', topic: 'L10 Dynamo vnodes',
      question: 'Why Dynamo uses Virtual Nodes (vnodes)?',
      enAnswer: '==Multiple virtual nodes per host== provide ==load balance==, ==heterogeneous capacity== matching, and ==parallel recovery==.',
      steps: ['白话：每台物理机挂多个虚拟节点：负载更均衡、强机多挂弱机少挂、故障恢复时多节点并行分摊。'],
    },
    {
      id: 'B09', group: 'compare9', isCalc: true, badge: '对比 #09', topic: 'L17 LLM 并行与服务阶段',
      question: 'Compare DP, TP, PP & Prefill vs Decode?',
      enAnswer: '**DP** (split data) | **TP** (split layer matrices) | **PP** (split layers, bubble ==(p-1)/m==)\n**Prefill**: compute-bound | **Decode**: ==memory-bandwidth-bound==.',
      steps: [
        '白话：DP 切样本、TP 切单层矩阵、PP 按层切分（有气泡）；Prefill 并行算 prompt 吃算力，Decode 逐字读 KV Cache 吃显存带宽。',
        'GPipe bubble = (p-1)/m (wall time fraction (p-1)/(m+p-1)).',
      ],
    },

    // ==================== 分组 S：官方样卷 Q1–Q5 ====================
    {
      id: 'S1a', group: 'sample', badge: '样卷 Q1(a)', topic: 'CSC4303 样卷 · TCP/UDP',
      question: 'Q1(a): TCP or UDP for (1) video streaming, (2) email?',
      enAnswer: '(1) **UDP**: fast, ==lost frames mostly fine==.\n(2) **TCP**: ==reliability is crucial==.',
      steps: ['样卷原句：(1) UDP: Performance is very important. Lost frames are mostly fine. (2) TCP: Reliability is crucial in the application.'],
    },
    {
      id: 'S1b', group: 'sample', badge: '样卷 Q1(b)', topic: 'CSC4303 样卷 · Flow Control',
      question: 'Q1(b): Goal of TCP flow control?',
      enAnswer: "==Match sending rate== to ==receiver's capacity==.",
      steps: ["样卷原句：The goal is to match packet sending rate to receiver's capacity."],
    },
    {
      id: 'S1c', group: 'sample', badge: '样卷 Q1(c)', topic: 'CSC4303 样卷 · DHCP',
      question: 'Q1(c): How a new node gets its IP at first boot?',
      enAnswer: '==DHCP== at bootstrap: node ==broadcasts== request, server ==offers an IP==.',
      steps: ['样卷原句：DHCP allows automatically configuring IP addresses at bootstrap. The node can send broadcast messages that delivered to all nodes. After receiving the request, DHCP server offers an address to it.'],
    },
    {
      id: 'S1d', group: 'sample', isCalc: true, badge: '样卷 Q1(d)', topic: 'CSC4303 样卷 · LPM',
      question: 'Q1(d): 0/0→A, .0.0/16→B, .32.0/20→C. Next hop for .40.1, .8.2, 192.24.1.1?',
      enAnswer: '(1) .40.1 → **/20 (C)** | (2) .8.2 → **/16 (B)** | (3) 192.24.1.1 → **0/0 (A)**',
      steps: ['/20 3rd octet span = 2^(24-20)=16 ⇒ [32, 47] matches 40.'],
    },
    {
      id: 'S2a', group: 'sample', badge: '样卷 Q2(a)', topic: 'CSC4303 样卷 · P2P',
      question: 'Q2(a): Napster vs Gnutella?',
      enAnswer: '**Napster**: ==centralized database==.\n**Gnutella**: ==decentralized with query flooding==.',
      steps: ['样卷原句：Napster utilizes centralized database for tracking file locations. Gnutella runs on decentralized networks and adopts query flooding in searching.'],
    },
    {
      id: 'S2b', group: 'sample', badge: '样卷 Q2(b)', topic: 'CSC4303 样卷 · Chord ID',
      question: 'Q2(b): How Chord node ID and key ID are determined?',
      enAnswer: 'Hashed with the ==same hash function==.',
      steps: ['样卷原句：Node ID and key ID are hashed values using the same hash function.'],
    },
    {
      id: 'S3a', group: 'sample', badge: '样卷 Q3(a)', topic: 'CSC4303 样卷 · RPC',
      question: 'Q3(a): at-most-once vs at-least-once: (1) flight booking, (2) read key?',
      enAnswer: "(1) ==at-most-once==: don't charge twice.\n(2) ==at-least-once==: reads don't alter state.",
      steps: ["样卷原句：(1) at-most-once: because we don't want to get charged twice for a single airline ticket (2) at-least-once: because reading a value more than once won't affect the state of data store."],
    },
    {
      id: 'S4a', group: 'sample', badge: '样卷 Q4(a)', topic: 'CSC4303 样卷 · HDFS/Dynamo',
      question: 'Q4(a): HDFS vs Dynamo: (1) log batch, (2) sub-second queries?',
      enAnswer: '(1) **HDFS**: write-once/append, ==streaming batch== reads.\n(2) **Dynamo**: ==low-latency, high-availability== ==sub-second queries==.',
      steps: ['样卷原句：(1) HDFS. Log data are write-once, mostly appended to. Batch analytics jobs are less latency-sensitive and perform streaming reads. (2) Dynamo. Dynamo can achieve low-latency access and high availability, making it suitable for interactive sub-second queries.'],
    },
    {
      id: 'S4b', group: 'sample', isCalc: true, badge: '样卷 Q4(b)', topic: 'CSC4303 样卷 · 容灾概率',
      question: 'Q4(b): 5000 hosts (1% monthly failure), 1000 blocks × 3 replicas: survival probability?',
      enAnswer: '**(1 - 0.01^3)^1000 = 0.999999^1000 ≈ 0.9990 (→ 1)**',
      steps: ['All 3 replicas fail = 0.01^3 = 10^-6 → 1 block survives = 0.999999 → 1000 blocks = 0.999999^1000.'],
    },
    {
      id: 'S5a', group: 'sample', isCalc: true, badge: '样卷 Q5(a)', topic: 'CSC4303 样卷 · DAG 加速比',
      question: 'Q5(a): DAG T1..T8 (5,5,8,6,8,6,5,3), 3 workers: speedup?',
      enAnswer: 'T_seq=46, T_par=**22** (T1-T3-T6-T8) ⇒ Speedup = 46/22 = **2.09**',
      steps: ['Branches: T2+T5=13, T3+T6=14 (critical), T4+T7=11 ⇒ 5+14+3=22.'],
    },
    {
      id: 'S5b', group: 'sample', isCalc: true, badge: '样卷 Q5(b)', topic: 'CSC4303 样卷 · MST AllGather',
      question: 'Q5(b): MST AllGather implementation & total cost across p nodes?',
      enAnswer: '==Gather + Broadcast== in MST: **2 log(p) α + log(p) nβ + ((p-1)/p) nβ**',
      steps: ['Gather = log(p)α + ((p-1)/p)nβ; Broadcast = log(p)(α + nβ).'],
    },

    // ==================== 分组 P：L02–L17 课件核心例题（48 P* + 3 M* + F0） ====================
    {
      id: 'P2.1', group: 'ppt', isCalc: true, badge: 'L02 · 2.1', topic: 'Store-and-Forward vs Cut-Through',
      question: 'L02: k-hop delay under Store-and-Forward vs Cut-Through (Prop, Trans=L/B)?',
      enAnswer: '**Store-and-Forward**: k·(Prop + Trans) | **Cut-Through**: k·Prop + Trans',
      steps: ['1-hop = propagation + transmission; Cut-Through pipelines after header so transmission L/B is paid once.'],
    },
    {
      id: 'P2.2', group: 'ppt', isCalc: true, badge: 'L02 · 2.2', topic: '瓶颈带宽',
      question: 'L02: 7-link path bandwidths [50, 37, 30, 104, 59, 17, 267]: max throughput?',
      enAnswer: 'Minimum link bandwidth = **17**',
      steps: ['Bottleneck throughput = min_i(B_i).'],
    },
    {
      id: 'P2.3', group: 'ppt', isCalc: true, badge: 'L02 · 2.3', topic: 'Stop-and-Wait 有效带宽',
      question: 'L02: 1250B, 5000km, c=2e8, B=100Mbps: propagation, RTT, transmission & effective bandwidth?',
      enAnswer: 'Propagation = **25 ms**, RTT = **50 ms**, Transmission = **0.1 ms** ⇒ Effective bandwidth = 10 kb / 50.1 ms ≈ **199.6 kbps**',
      steps: ['L = 1250×8 = 10,000 bits; Effective bandwidth = L / (RTT + L/B) (0.2% utilization).'],
    },
    {
      id: 'P2.4', group: 'ppt', isCalc: true, badge: 'L02 · 2.4', topic: 'Checksum 检错',
      question: 'L02: Blocks (0,9|9), (6,7,8|21), (4,5|7), (1,2,3|6): which fails?',
      enAnswer: '**Block 3 (4, 5 | 7)**: 4 + 5 = 9 ≠ 7',
      steps: ['All other sums match trailing checksum; Block 3 is corrupted.'],
    },
    {
      id: 'P3.1', group: 'ppt', badge: 'L03 · 3.1', topic: '3-Way 拒旧包',
      question: 'L03: How 3-way handshake rejects stale SYN(x) & stale data(x+1, z+1)?',
      enAnswer: 'Stale SYN: client has no open request for ACK = x+1 → sends **RST**.\nStale data: server expects y+1, sees z+1 ≠ y+1 → **reject**.',
      steps: ['Server replies SYN(y, x+1); client has no open request for x → REJECT.', 'Server expects ACK=y+1; stale ACK=z+1 mismatches → drop.'],
    },
    {
      id: 'P4.1', group: 'ppt', isCalc: true, badge: 'L04 · 4.1', topic: 'Stop-and-Wait 满管道窗口',
      question: 'L04: B=1→10Mbps, D=50ms (RTT=100ms), L=10kb: U & window W?',
      enAnswer: '**Ignore L/B**: 10% / 1%, W = **10 / 100**\n**Exact (+L/B)**: 10 Mbps transmission = 1 ms → U = **0.99%**, W = **101**',
      steps: ['B=1Mbps exact: transmission=10ms, cycle=110ms → U=9.09%, W=11', 'B=10Mbps exact: transmission=1ms, cycle=101ms → U=1/101=0.9901%, W=ceil(101/1)=101.'],
    },
    {
      id: 'M1.2', group: 'ppt', isCalc: true, badge: 'L05 · M1.2', topic: 'Tahoe vs Reno 演练',
      question: 'L05: cwnd=1, ssthresh=8: (a) RTTs to 8? (b) 3 Duplicate ACKs at cwnd=12?',
      enAnswer: '(a) **3 RTTs** (1→2→4→8)\n(b) ssthresh = **6**; **Tahoe cwnd = 1**, **Reno cwnd = 6**',
      steps: ['Slow start doubles per RTT: 0→1, 1→2, 2→4, 3→8.', 'On 3 duplicate ACKs: ssthresh = 12/2 = 6; Tahoe→1, Reno→6.'],
    },
    {
      id: 'P4.2', group: 'ppt', badge: 'L04 · 4.2', topic: 'GBN 丢包时序',
      question: 'L04: GBN W=4, send 0..3, packet 2 lost: receiver & sender action?',
      enAnswer: 'Receiver drops out-of-order 3,4,5 and repeats **ACK 1**; timeout resends **2,3,4,5**.',
      steps: ['Packets 0,1 ACKed → sends 4,5; packets 3,4,5 discarded; timeout at 2 resends entire window.'],
    },
    {
      id: 'P4.3', group: 'ppt', badge: 'L04 · 4.3', topic: 'SR 重传时序',
      question: 'L04: SR W=4, send 0..3, packet 2 lost: receiver & sender action?',
      enAnswer: 'Receiver ==buffers== 3,4,5 and ACKs each; timeout resends ==only packet 2==, then delivers 2..5.',
      steps: ['Out-of-order packets in [2..5] buffered; packet 2 timeout resends 1 packet only.'],
    },
    {
      id: 'P4.4', group: 'ppt', isCalc: true, badge: 'L04 · 4.4', topic: '序号回绕歧义',
      question: 'L04: 2-bit seq {0..3}, SR W=3, ACKs 0,1,2 lost: wrap-around bug & bound?',
      enAnswer: 'Window slides to {3,0,1}; resent **packet 0** looks new.\nNeed **SR: N_seq >= 2W**, **GBN: N_seq >= W+1**.',
      steps: ['W=3 needs >=6 sequence numbers (4 is ambiguous).'],
    },
    {
      id: 'P4.5', group: 'ppt', isCalc: true, badge: 'L04 · 4.5', topic: '滑动窗口 SEQ/ACK/WIN',
      question: 'L04: 4KB buffer empty: send 2KB → ACK → send 2KB → ACK → app reads 2KB → send 1KB',
      enAnswer: 'Invariant: **SEQ + len <= ACK + WIN**.\nACK=2048, WIN=2048 → ACK=4096, WIN=0 (blocked) → read 2KB ⇒ WIN=2048.',
      steps: ['Step1: SEQ=0 (2KB)', 'Step2: ACK=2048, WIN=2048', 'Step3: SEQ=2048 (2KB)', 'Step4: ACK=4096, WIN=0', 'Step5: WIN=2048', 'Step6: SEQ=4096 (1KB).'],
    },
    {
      id: 'P4.6', group: 'ppt', isCalc: true, badge: 'L04 · 4.6', topic: 'Timeout = SRTT + 4*Svar',
      question: 'L04: RTT jumps 200ms → 850ms: Timeout formula & example value?',
      enAnswer: '**Timeout = SRTT + 4·Svar** (e.g., 430 + 4×130 = **950 ms**) + **Karn\'s rule** (skip retransmitted ACKs).',
      steps: ['High Svar absorbs jitter spike so TCP avoids false timeouts.'],
    },
    {
      id: 'P5.1', group: 'ppt', isCalc: true, badge: 'L05 · 5.1', topic: 'Max-Min Fairness',
      question: 'L05: Cap=1: A(R1-R2-R3), B(R4-R5-R2-R3), C,D(R4-R5-R6). Rates?',
      enAnswer: '**B = C = D = 1/3** (R4-R5 saturated), **A = 2/3** (R2-R3 saturated)',
      steps: ['R1: R4-R5 carries B,C,D → 1/3 each', 'R2: R2-R3 left 1-1/3 = 2/3 → A = 2/3.'],
    },
    {
      id: 'P5.2', group: 'ppt', isCalc: true, badge: 'L05 · 5.2', topic: '拥塞避免与快重传',
      question: 'L05: (a) +1 MSS/RTT via ACK? (b) Ack 10,11,12,13,13,13,13?',
      enAnswer: '(a) On each new ACK: **cwnd += 1/cwnd**.\n(b) 3rd duplicate Ack 13 → ==Fast Retransmit Data 14==.',
      steps: ['~cwnd ACKs per RTT sum to +1 MSS; 4th Ack 13 total triggers Fast Retransmit.'],
    },
    {
      id: 'P6.1', group: 'ppt', badge: 'L06 · 6.1', topic: 'poll() 与 SO_REUSEADDR',
      question: 'L06: Why SO_REUSEADDR & poll() loop structure?',
      enAnswer: '**SO_REUSEADDR** skips TIME_WAIT bind error. **fds[0]** listens (accept); **fds[1..]** receive (0 → close).',
    },
    {
      id: 'P7.1', group: 'ppt', isCalc: true, badge: 'L07 · 7.1', topic: '二进制转 IPv4',
      question: 'L07: Convert 00010010 00011111 00000000 00000001 to dotted IPv4',
      enAnswer: '**18.31.0.1**',
      steps: ['00010010=18, 00011111=31, 00000000=0, 00000001=1.'],
    },
    {
      id: 'P7.2', group: 'ppt', isCalc: true, badge: 'L07 · 7.2', topic: 'IP 分片',
      question: 'L07: 4000B datagram (20B header), MTU=1500: fragment lengths, MF, offsets?',
      enAnswer: 'F1: **1500, MF=1, offset=0** | F2: **1500, MF=1, offset=185** | F3: **1040, MF=0, offset=370**',
      steps: ['Max payload = floor((1500-20)/8)*8 = 1480B; offset = byte_offset/8', 'Payload 3980 = 1480 + 1480 + 1020 (+20 header = 1040); PPT slide writes 1060 if treating 4000B as data.'],
    },
    {
      id: 'P7.3', group: 'ppt', isCalc: true, badge: 'L07 · 7.3', topic: 'LPM 路由表匹配',
      question: 'L07: 192.24.0.0/19→D, .12.0/22→B. Next hop: (1) .6.0, (2) .14.32, (3) .54.0?',
      enAnswer: '(1) .6.0 → **D** | (2) .14.32 → **B (/22 longest)** | (3) .54.0 → **no match**',
      steps: ['/19 covers 0..31; /22 covers 12..15.'],
    },
    {
      id: 'P7.4', group: 'ppt', badge: 'L07 · 7.4', topic: '分层路由与次优路径',
      question: 'L07: Why 1A→5C takes 5 hops flat via 1B, but picks 1C under hierarchy?',
      enAnswer: 'Hierarchical entry **5.*** aggregates Domain 5 via shorter exit **1C** → ==suboptimal path and blackholes==.',
    },
    {
      id: 'P7.5', group: 'ppt', isCalc: true, badge: 'L07 · 7.5', topic: 'CIDR 子网划分与聚合',
      question: 'L07: (1) Split 128.208.0.0/16: EE(16K), Art(8K), CS(32K); (2) Aggregate .0/21, .8/22, .16/20',
      enAnswer: '(1) EE=**.0.0/18**, Art=**.96.0/19**, CS=**.128.0/17**\n(2) Aggregate = **192.24.0.0/19**',
      steps: ['16K=2^14(/18), 8K=2^13(/19), 32K=2^15(/17)', '[0..7], [8..11], [16..31] share top 3 bits of 3rd byte (16+3=/19).'],
    },
    {
      id: 'P8.1', group: 'ppt', isCalc: true, badge: 'L08 · 8.1', topic: 'DV 同步迭代',
      question: 'L08: 8-node graph Distance Vector from A: rounds & final distances?',
      enAnswer: 'Final distances from A: **{A:0, B:4, C:6, D:8, E:7, F:7, G:7, H:9}**',
      steps: ['D_x(y) = min_v {c(x,v) + D_v(y)}', 'R1: B=4,E=10; R2: C=6,D=12,E=8,F=7,G=7; R3: D=8,E=7,H=9.'],
    },
    {
      id: 'P8.2', group: 'ppt', badge: 'L08 · 8.2', topic: 'Count-to-Infinity',
      question: 'L08: A-B-C (B-A=1, C-A=2). Why A-B break loops in Distance Vector?',
      enAnswer: 'B sets d(A)=∞, adopts C\'s **stale d_C(A)=2** → sets **3**, C updates **4** → loops to ∞.',
    },
    {
      id: 'P8.3', group: 'ppt', isCalc: true, badge: 'L08 · 8.3', topic: 'Dijkstra & 转发表',
      question: 'L08: Same 8-node graph: (1) Dijkstra pop from A; (2) Router E table?',
      enAnswer: 'Pop order: **A(0),B(4),C(6),E(7),F(7),G(7),D(8),H(9)**\nE table: A:7(C), B:3(C), C:1(C), D:2(D), F:2(F), G:6(F), H:4(C)',
      steps: ['Router E table format: Destination : Distance (NextHop); E:0(--).'],
    },
    {
      id: 'P8.4', group: 'ppt', badge: 'L08 · 8.4', topic: 'LS 节点宕机泛洪',
      question: 'L08: Node G crashes: who sends what in Link-State?',
      enAnswer: 'G\'s neighbors (**B, F**) detect via Hello → flood new **LSP** (G links = ∞, seq+1) → all rerun ==Dijkstra==.',
    },
    {
      id: 'P9.1', group: 'ppt', isCalc: true, badge: 'L09 · 9.1', topic: 'Chord Finger Table',
      question: 'L09: Chord m=3, nodes {0,1,2,6}: owners of key 7, 1 & path from N1 to 7?',
      enAnswer: 'key 7 → **N0**, key 1 → **N1** | Path N1 → key 7: **N1 → N6 → N0** (2 hops)',
      steps: ['finger[i] = successor((n + 2^i) mod 8): N0:[1,2,6], N1:[2,6,6], N2:[6,6,6], N6:[0,0,2].'],
    },
    {
      id: 'P10.1', group: 'ppt', isCalc: true, badge: 'L10 · 10.1', topic: '模哈希扩容迁移',
      question: 'L10: h(x)=x+1, 9 keys {5,7,10,11,27,29,36,38,40} resize %4→%5: how many move?',
      enAnswer: '**8 of 9 move (88.9%)** — only key=40 (41%4 = 41%5 = 1) stays.',
      steps: ['Contrast: Consistent Hashing moves only ~1/N keys.'],
    },
    {
      id: 'P10.2', group: 'ppt', badge: 'L10 · 10.2', topic: 'Consistent Hash 迁移与 RF=3',
      question: 'L10: (a) node 4 added before node 3: what moves? (b) virtual nodes [n1,n2,n1,n4], RF=3?',
      enAnswer: '(a) Keys counterclockwise between predecessor and node 4.\n(b) Skip duplicate n1 → **{node1, node2, node4}**.',
    },
    {
      id: 'P10.3', group: 'ppt', isCalc: true, badge: 'L10 · 10.3', topic: 'Quorum 矩阵 (R, W)',
      question: 'L10: RF=3: consistency & fault tolerance of (2,2),(3,1),(1,3),(3,3),(1,1)?',
      enAnswer: 'Strong iff **R+W > 3**: (2,2) 1 failure; (3,1) fast write (0R/2W); (1,3) fast read (2R/0W); (3,3) 0; **(1,1) NOT consistent**.',
      steps: ['Read tolerance <= RF - R; Write tolerance <= RF - W (0R/2W = 0 read / 2 write failures).'],
    },
    {
      id: 'P10.4', group: 'ppt', isCalc: true, badge: 'L10 · 10.4', topic: 'LWW & Read Repair',
      question: 'L10: N2:[B(125),3(64),X(64)], N3:[A(64),3(64),Y(243)]. LWW result & repair?',
      enAnswer: 'Returns **[5 | B | 3 | Y]** (latest timestamp per column); Read Repair updates N2 Col3=Y, N3 Col1=B.',
      steps: ['Col1: 125>64→B; Col2: 3; Col3: 243>64→Y.'],
    },
    {
      id: 'M4.1b', group: 'ppt', isCalc: true, badge: 'L10 · M4.1b', topic: 'Dynamo VC 冲突合并',
      question: 'L10: D2=[(Sx,2)] → C1 writes D3@Sy, C2 writes D4@Sz → reconcile D5@Sx?',
      enAnswer: 'D3=[(Sx,2),(Sy,1)], D4=[(Sx,2),(Sz,1)] (conflict) ⇒ **D5=[(Sx,3),(Sy,1),(Sz,1)]**',
      steps: ['Reconcile via Sx merges context and increments Sx counter 2→3.'],
    },
    {
      id: 'P11.1', group: 'ppt', isCalc: true, badge: 'L11 · 11.1', topic: 'HTTP RTT 计算',
      question: 'L11: 1 HTML + N objects (N=2): RTT for non-persistent, persistent, persistent+pipeline?',
      enAnswer: 'Non-persistent: **2(1+N)=6** | Persistent (no pipeline): **2+N=4** | Pipelined: **3 RTT**',
      steps: ['Non-persistent: 2 RTT per object; Pipelined: 1 TCP + 1 HTML + 1 batched N objects.'],
    },
    {
      id: 'P11.2', group: 'ppt', badge: 'L11 · 11.2', topic: 'DNS 递归与迭代',
      question: 'L11: Empty-cache DNS lookup steps & recursive vs iterative?',
      enAnswer: 'Host → Local DNS: ==recursive==.\nLocal DNS → Root → TLD → Authoritative: ==iterative== (returns IP to Host).',
    },
    {
      id: 'P11.3', group: 'ppt', isCalc: true, badge: 'L11 · 11.3', topic: 'CDN 跳数对比',
      question: 'L11: Origin=4 hops, Edge=2 hops, 3 fetches: hops before vs after CDN?',
      enAnswer: 'Before: 3×4 = **12 hops** | After (1 cold miss + hits): 4 + 2 = **6 hops**',
      steps: ['Cold miss pulls origin→edge (4 hops) then edge→user (2 hops), caching for later requests.'],
    },
    {
      id: 'P12.1', group: 'ppt', badge: 'L12 · 12.1', topic: 'At-Least-Once 隐患',
      question: 'L12: Why At-Least-Once fails even on put(x, val)?',
      enAnswer: '1) Non-idempotent Debit runs twice.\n2) Delayed retry of old `put(x,10)` overwrites newer `put(x,20)`.',
    },
    {
      id: 'P12.2', group: 'ppt', badge: 'L12 · 12.2', topic: 'At-Most-Once 去重与GC',
      question: 'L12: At-Most-Once Server deduplication logic & memory cleanup?',
      enAnswer: 'If `seen[xid]` return `old[xid]`; else execute and cache.\nClient piggybacks `seen <= X` to free old entries.',
    },
    {
      id: 'P13.1', group: 'ppt', isCalc: true, badge: 'L13 · 13.1', topic: '机架网络距离',
      question: 'L13: d1{r1(n1,n2), r2(n3)}, d2{r3(n4)}: d(n1,n1/n2/n3/n4)?',
      enAnswer: 'Same node = **0**, same rack = **2**, same datacenter = **4**, cross-datacenter = **6**',
      steps: ['2 hops per hierarchy level crossed.'],
    },
    {
      id: 'P13.2', group: 'ppt', badge: 'L13 · 13.2', topic: 'GFS 写流解耦',
      question: 'L13: How GFS decouples data flow & control flow on writes?',
      enAnswer: 'Data pipelines along closest Chunkservers into LRU; client sends Write → **Primary assigns serial order** and forwards.',
    },
    {
      id: 'P13.3', group: 'ppt', isCalc: true, badge: 'L13 · 13.3', topic: 'HDFS 读写磁盘量',
      question: 'L13: Write 4MB (RF=3) & Read 2MB (RF=4): disk traffic?',
      enAnswer: 'Write: 4×3 = **12 MB** | Read: **2 MB** (1 closest replica)',
      steps: ['Writes replicate to all RF=3 disks; reads pull from nearest single healthy replica.'],
    },
    {
      id: 'P14.1', group: 'ppt', isCalc: true, badge: 'L14 · 14.1', topic: 'Cristian 时钟同步',
      question: 'L14: Client T1→Server T2,T3→Client T4, min 1-way d_min: new time & max error?',
      enAnswer: 'δ=(T4-T1)-(T3-T2), **T_new = T3 + δ/2**, Error = **±(δ/2 - d_min)**',
      steps: ['One-way delay is bounded in [d_min, δ - d_min].'],
    },
    {
      id: 'P14.2', group: 'ppt', isCalc: true, badge: 'L14 · 14.2', topic: 'Lamport C(e).PID',
      question: 'L14: P1..P4 Lamport C(e).PID & total order?',
      enAnswer: '**a(1.1)<b(2.1)<c(3.1)<d(3.2)<e(4.2)<f(4.3)<h(5.4)<i(6.4)<g(7.3)**',
      steps: ['Local/send: C_i+=1; Receive: C_j=max(C_j,timestamp)+1; ties broken by ascending PID.'],
    },
    {
      id: 'P14.3', group: 'ppt', badge: 'L14 · 14.3', topic: 'Totally-Ordered Multicast',
      question: 'L14: SF/NY bank: why a,b,d,c fails & valid total orders?',
      enAnswer: 'Fails because c→d is causal; valid: **a,b,c,d,e,f** (or f,e). Requires ==FIFO + all ACKs + higher timestamp==.',
    },
    {
      id: 'P14.4', group: 'ppt', isCalc: true, badge: 'L14 · 14.4', topic: 'Vector Clock 算例',
      question: 'L14: P1:a,b→c; P2:c,d→f; P3:e,f: VCs & compare w=[1,0,0], z=[2,2,0], a=[0,0,1]?',
      enAnswer: 'a[1,0,0], b[2,0,0], e[0,0,1], c[2,1,0], d[2,2,0], f[2,2,2]. **w→z**; **a||w**.',
      steps: ['w < z component-wise ⇒ w→z; a and w incomparable ⇒ a || w.'],
    },
    {
      id: 'P15.1', group: 'ppt', isCalc: true, badge: 'L15 · 15.1', topic: 'DAG 关键路径加速比',
      question: 'L15: T1(10)→T4(5)→T6(10), T2(5)→T5(20)→T6(10), T3(15): T_seq, T_par(3), speedup?',
      enAnswer: 'T_seq = **65**, T_par = **35** (T2-T5-T6) ⇒ Speedup = 65/35 ≈ **1.857**',
      steps: ['1-worker sum = 10+5+15+5+20+10 = 65; critical path = 5+20+10 = 35.'],
    },
    {
      id: 'P15.2', group: 'ppt', isCalc: true, badge: 'L15 · 15.2', topic: '多路争抢与集合通信',
      question: 'L15: M messages of size n on 1 link & full-vector length n convention?',
      enAnswer: 'Contention = **α + M·n·β**; Scatter/Gather/AllGather/ReduceScatter split vector n into **n/p** chunks.',
      steps: ['M flows share link bandwidth linearly: M·n·β + 1 latency α.'],
    },
    {
      id: 'P16.1', group: 'ppt', isCalc: true, badge: 'L16 · 16.1', topic: 'MST 树集合通信公式',
      question: 'L16: MST costs for Broadcast, Reduce, Scatter/Gather, AllGather, ReduceScatter, AllReduce?',
      enAnswer: 'AllGather: **2log(p)α + (log p + (p-1)/p)nβ** | AllReduce: **2log(p)α + 2log(p)nβ + log(p)nγ**',
      steps: [
        'Broadcast: log(p)(α+nβ); Reduce: +log(p)nγ',
        'Scatter/Gather: log(p)α + ((p-1)/p)nβ; ReduceScatter adds log(p)nγ.',
      ],
    },
    {
      id: 'P16.2', group: 'ppt', isCalc: true, badge: 'L16 · 16.2', topic: 'Ring 通信公式与选型',
      question: 'L16: Ring AllReduce cost & when to choose MST vs Ring?',
      enAnswer: 'Ring AllReduce = **2(p-1)α + ((p-1)/p)n(2β+γ)**.\nSmall messages → **MST**; Large messages → **Ring**.',
      steps: ['Small messages (α dominates): MST O(log p)α < 2(p-1)α; Large messages (β dominates): Ring < 2nβ independent of p.'],
    },
    {
      id: 'M6.1', group: 'ppt', isCalc: true, badge: 'L16 · M6.1', topic: 'MST vs Ring 数值算例',
      question: 'L16: p=8, α=10μs, β=1ns/elem: Tree vs Ring for n=10^8 and n=10?',
      enAnswer: 'n=10^8: **Ring 0.175s** < Tree 0.600s (**3.43x**)\nn=10: **Tree 60.06μs** < Ring 140.02μs',
      steps: ['Tree=6(α+nβ), Ring=14(α+nβ/8); 7/8 canceled by p=8? No: (p-1)/p*2 = 14/8 = 7/4.'],
    },
    {
      id: 'P17.1', group: 'ppt', isCalc: true, badge: 'L17 · 17.1', topic: 'Ring 胜过 Tree 的本质',
      question: 'L17: Why Ring scales better than Parameter Server & non-pipelined Tree (N GPUs, M parameters)?',
      enAnswer: 'Tree sends full M in 2log(N) steps → **2M·log(N)/B**.\nRing pipelines **M/N** chunks → **2M/B** (independent of N).',
      steps: ['Parameter Server bottlenecks single server with 2NM traffic.'],
    },
    {
      id: 'P17.2', group: 'ppt', badge: 'L17 · 17.2', topic: 'CNN 混合并行与 TP 切法',
      question: 'L17: (a) Conv vs FC parallelism; (b) Column-split vs Row-split TP?',
      enAnswer: '(a) **Data Parallel (DP) for Conv** (5% parameters), **Tensor Parallel (TP) for FC** (95%).\n(b) Column-split → Gather; Row-split → **AllReduce sum**.',
    },
    {
      id: 'P17.3', group: 'ppt', isCalc: true, badge: 'L17 · 17.3', topic: 'Pipeline Bubble 与 1F1B',
      question: 'L17: p=4, m=8: (a) Bubble? (b) m for Bubble <15%? (c) 1F1B memory?',
      enAnswer: '(a) **3/8 = 37.5%** (wall: 3/11=27.3%) | (b) 3/m<0.15 ⇒ **m >= 21** | (c) 1F1B: **O(m) → O(p)**',
      steps: ['Slide 40 Bubble=(p-1)/m; 1F1B frees activations early so peak memory scales with p not m.'],
    },
    {
      id: 'P17.4', group: 'ppt', isCalc: true, badge: 'L17 · 17.4', topic: 'Continuous Batching & KV 显存',
      question: 'L17: (a) Continuous Batching? (b) 32L, 8 KV heads, d=128, BF16: 8K tokens & 64 requests?',
      enAnswer: '(a) Replace finished requests per iteration.\n(b) 128 KiB/token → 8K = **1 GiB** → 64 requests = **64 GiB**.',
      steps: ['KV/token = 2(K&V) × 32 × 8 × 128 × 2B = 131,072B = 128 KiB; ×8192 = 1 GiB.'],
    },
    {
      id: 'F0', group: 'calc', isCalc: true, badge: '总表', topic: '10 核心公式速查',
      question: 'Exam 10 Core Formulas Cheat Sheet',
      enAnswer: 'Eff_BW=L/(RTT+L/B) | W=ceil((RTT+L/B)/(L/B)) | SR: N_seq>=2W | Timeout=SRTT+4·Svar\nMaxData=⌊(MTU-20)/8⌋·8 | HDFS=(1-p^3)^B | Bubble=(p-1)/m | KV=2·L·H_kv·d·B',
      steps: [
        '1. Propagation = distance/c; Transmission = L/B',
        '2. Cristian: δ=(T4-T1)-(T3-T2), Error=±(δ/2-d_min)',
        '3. DAG Speedup = T_seq/T_par',
        '4. Ring AllReduce = 2(p-1)α + ((p-1)/p)n(2β+γ)',
      ],
    },

    // ==================== 分组 E：样卷反面延伸（11 卡） ====================
    {
      id: 'E01', group: 'sampleExt', badge: 'Q1(a) 反面', topic: 'L03–L04 TCP/UDP 代价',
      question: 'Q1(a) 反面: When to pick TCP vs UDP & what each sacrifices?',
      enAnswer: '**TCP**: ==reliable, ordered== delivery, but ==higher latency and overhead==.\n**UDP**: ==low latency==, no handshake, but ==may drop or reorder==.',
      steps: ['白话：样卷考视频选 UDP、邮件选 TCP；反面问选某一方的代价时，答 TCP 可靠有序但握手重传慢，UDP 低延迟但可能丢包乱序。'],
    },
    {
      id: 'E02', group: 'sampleExt', badge: 'Q1(b) 反面', topic: 'L05 拥塞控制目标',
      question: 'Q1(b) 反面: Goal & mechanism of TCP congestion control (vs flow control)?',
      enAnswer: 'Prevent ==network overload== via ==cwnd== using ==Slow Start, AIMD, Fast Retransmit and Recovery==.',
      steps: ['白话：样卷 Q1(b) 考了 Flow Control（护接收方缓存 WIN）；反面考 Congestion Control（护中间网络别堵死，靠 cwnd + 慢启动/AIMD/快重传恢复）。'],
    },
    {
      id: 'E03', group: 'sampleExt', badge: 'Q1(c) 反面', topic: 'L07 DHCP 四步与广播',
      question: 'Q1(c) 反面: Why DHCP broadcasts at boot & what are the 4 DORA steps?',
      enAnswer: 'Host has ==no IP at boot==, so it broadcasts (**255.255.255.255**): ==Discover -> Offer -> Request -> ACK==.',
      steps: ['白话：开机（boot）时主机还没有 IP，只能全网广播喊话；四步 DORA 拿完后还分配子网掩码、网关、DNS 与租期（lease time）。'],
    },
    {
      id: 'E04', group: 'sampleExt', badge: 'Q2(a) 反面', topic: 'L09 BitTorrent 机制',
      question: 'Q2(a) 反面: How BitTorrent avoids flooding and free-riding vs Gnutella?',
      enAnswer: '==Chunked download== + ==rarest-first== boosts throughput; ==tit-for-tat== rewards peers who upload back.',
      steps: ['白话：样卷 Q2(a) 只对比 Napster（中心库）和 Gnutella（泛洪）；BitTorrent 靠切片并行 + 最稀缺块优先（rarest-first）+ 上传换下载（tit-for-tat）防白嫖。'],
    },
    {
      id: 'E05', group: 'sampleExt', badge: 'Q2(b) 反面', topic: 'L09 Chord 加速查找',
      question: 'Q2(b) 反面: How Chord avoids O(N) ring scan to achieve O(log N) lookup?',
      enAnswer: 'Each node keeps a ==Finger Table== at ==exponential offsets (n + 2^i)==, ==halving distance== per hop.',
      steps: ['白话：样卷 Q2(b) 只问节点与键 ID 怎么定（同一哈希）；反面问查找为何只要 O(log N) 跳：靠 Finger Table 按 2^i 指数跨步，每跳把距离至少减半。'],
    },
    {
      id: 'E06', group: 'sampleExt', badge: 'Q3(a) 反面', topic: 'L12 at-least-once 好处',
      question: 'Q3(a) 反面: Benefits of at-least-once RPC & when is it safe?',
      enAnswer: '==Stateless server== with ==no reply cache or sequence table== (low overhead); safe for ==idempotent operations==.',
      steps: ['白话：at-least-once 服务端无需维护 xid 去重表和回复缓存、无状态且内存开销极低；适合只读或幂等（重复执行结果不变）操作。'],
    },
    {
      id: 'E07', group: 'sampleExt', badge: 'Q3(a) 反面', topic: 'L12 at-most-once 实现',
      question: 'Q3(a) 反面: How at-most-once prevents duplicates & avoids unbounded memory?',
      enAnswer: 'Tag each request with ==unique xid== and ==cache replies==; ==cumulative ACKs== free old entries (disk log for crashes).',
      steps: ['白话：客户端带唯一 xid 重传复用；服务端查 seen[xid] 直接返回 old[xid]；靠累积确认（seen <= X）清理旧表项；防重启丢失需写盘。'],
    },
    {
      id: 'E08', group: 'sampleExt', isCalc: true, badge: 'Q4(a) 反面', topic: 'L10 Dynamo Quorum 另一半',
      question: 'Q4(a) 反面: Why R + W > N (not >=) & compare (W=1, R=3) vs (W=3, R=1) vs (W=2, R=2)?',
      enAnswer: 'Need ==strictly R+W > N== for overlap (==R+W = N still has zero overlap==).\n**W=1,R=3**: fast write, slow read; **W=3,R=1**: fast read, slow write.',
      steps: [
        '白话：强一致必须严格大于（R+W > N），等于 N（如 N=3,W=2,R=1）仍可能 0 重叠读到旧值！',
        'N=3 权衡：(2,2) 均衡且容忍 1 故障；(W=1,R=3) 写极快但单点故障易丢写且读不能容错；(W=3,R=1) 读极快高可用但写慢且任意节点挂则写失败；(1,1) 最快但无重叠。',
      ],
    },
    {
      id: 'E09', group: 'sampleExt', badge: 'Q4(b) 反面', topic: 'L10/L13 HDFS 机架与 Sloppy 陷阱',
      question: 'Q4(b) 反面: HDFS 3-replica rack placement & NameNode limit; does Sloppy Quorum keep strong consistency?',
      enAnswer: 'HDFS puts ==1 local rack, 2 remote racks== (single NameNode = bottleneck).\n**Sloppy Quorum** keeps writes available, ==breaks strict overlap==.',
      steps: ['白话：HDFS 三副本 1 本机架 + 2 跨机架防整机架断电，但单 NameNode 有内存与单点限制；Dynamo 开了 Sloppy Quorum 写到备用节点时，读常规节点会读不到最新写。'],
    },
    {
      id: 'E10', group: 'sampleExt', isCalc: true, badge: 'Q5(a) 反面', topic: 'L15 DAG 受限工人排班',
      question: 'Q5(a) 反面: How to compute T_par when workers < parallel branches (e.g., 2 workers on 3 branches)?',
      enAnswer: 'Critical path is only a ==lower bound==; simulate ==greedy earliest-start schedule== (longest ready task first).',
      steps: [
        '白话：样卷给 3 个 worker 刚好覆盖 3 条分支，所以 T_par = 关键路径 22；若题目改成 2 个 worker，不能直接套关键路径！',
        '做法：按拓扑就绪顺序画时间轴模拟（先填满空闲 worker，谁先做完谁接下一就绪任务），取最后完工时刻再算 Speedup = T_seq / T_par。',
      ],
    },
    {
      id: 'E11', group: 'sampleExt', isCalc: true, badge: 'Q5(b) 反面', topic: 'L16 MST 全家桶公式',
      question: 'Q5(b) 反面: MST formulas for Reduce, Scatter/Gather, AllReduce & Ring-AllReduce?',
      enAnswer: '**Reduce**: ==log(p)(α+nβ+nγ)== | **Scatter/Gather**: ==log(p)α+((p-1)/p)nβ==\n**MST AllReduce**: 2log(p)(α+nβ)+log(p)nγ | **Ring**: ==2(p-1)α+((p-1)/p)n(2β+γ)==',
      steps: [
        '白话：样卷 Q5(b) 只考了 AllGather（Gather+Broadcast）；反面最易考 Reduce / Scatter / AllReduce 公式！',
        '短消息（α 主导）选 MST（步数 log p 最少）；长消息（nβ 主导）选 Ring（每卡传输量 ~2n 与节点数 p 无关）。',
      ],
    },

    // ==================== 分组 V：考题高频词（9 卡） ====================
    {
      id: 'V01', group: 'vocab', badge: '高频词 #01', topic: 'L07 启动引导',
      question: 'boot / bootstrap（如 at first boot / at bootstrap）',
      enAnswer: '==boot / bootstrap== = **开机启动 / 初始入网** → 节点刚通电还没有 IP，只能靠 ==DHCP== 广播求地址。',
      steps: ['白话：样卷 Q1(c) 原话 "at the first time" / "at bootstrap"，看到 boot/bootstrap 就选 DHCP + 255.255.255.255 广播 + DORA。'],
    },
    {
      id: 'V02', group: 'vocab', badge: '高频词 #02', topic: 'L12 幂等与状态',
      question: 'idempotent / alter (affect) state / side effect',
      enAnswer: '==idempotent== = **幂等（执行多次结果不变）** → 只读/幂等用 **at-least-once**；改状态（如扣款）用 **at-most-once**。',
      steps: ['白话：样卷 Q3(a) 原句 "won\'t affect the state"，看到 read-only / idempotent 选 at-least-once；看到 charge / debit / state change 选 at-most-once。'],
    },
    {
      id: 'V03', group: 'vocab', badge: '高频词 #03', topic: 'L10 陈旧数据',
      question: 'stale data / eventual consistency',
      enAnswer: '==stale data== = **陈旧旧数据**；==eventual consistency== = **最终一致性** → R+W<=N 或 Sloppy Quorum 可能读到旧值。',
      steps: ['白话：stale 不是报错，而是“版本过期”；Dynamo 为保高可用短期允许读到 stale data，后台再通过 Read Repair / Merkle Tree 同步一致。'],
    },
    {
      id: 'V04', group: 'vocab', badge: '高频词 #04', topic: 'L10/L13 亚秒交互',
      question: 'sub-second / latency-sensitive / interactive',
      enAnswer: '==sub-second== = **亚秒级（<1秒）**；==interactive== = **实时交互** → 题干出现立刻选 **Dynamo**（低延迟读写）。',
      steps: ['白话：样卷 Q4(a)(2) 信号词！看到 interactive / sub-second queries / low-latency 就选 Dynamo，别选成 HDFS。'],
    },
    {
      id: 'V05', group: 'vocab', badge: '高频词 #05', topic: 'L13 批处理流式读',
      question: 'write-once / append / streaming reads / batch',
      enAnswer: '==write-once/append== = **一次写追加**；==streaming reads== = **连续顺序扫大文件** → 看到直接选 **HDFS / GFS**。',
      steps: ['白话：样卷 Q4(a)(1) 信号词！logs + append + batch analytics + streaming reads = HDFS（不在乎单次低延迟，追求大块吞吐）。'],
    },
    {
      id: 'V06', group: 'vocab', badge: '高频词 #06', topic: 'L10 法定人数与容错',
      question: 'quorum / overlap / fault tolerance',
      enAnswer: '==quorum== = **法定最小节点数**；==overlap== = **读写集合交集** → **R + W > N** 保证交集 >= 1，容错 = **N - W** 或 **N - R**。',
      steps: ['白话：看到 overlap 就用抽屉原理写 R+W > N；看到 fault tolerance 就用总副本 N 减去要求在线的 W 或 R。'],
    },
    {
      id: 'V07', group: 'vocab', badge: '高频词 #07', topic: 'L09 P2P 架构词',
      question: 'centralized / query flooding / single point of failure / tit-for-tat',
      enAnswer: '==query flooding== = **泛洪查询**（Gnutella）；==single point of failure== = **单点故障**（Napster）；==tit-for-tat== = **上传换下载**（BitTorrent）。',
      steps: ['白话：P2P 三代题干高频词：centralized index 对应 Napster 单点故障；decentralized + flooding 对应 Gnutella；rarest-first / tit-for-tat 对应 BitTorrent。'],
    },
    {
      id: 'V08', group: 'vocab', badge: '高频词 #08', topic: 'L15/L17 并行与瓶颈',
      question: 'critical path / speedup / compute-bound vs memory-bandwidth-bound',
      enAnswer: '==critical path== = **最长依赖链**；==compute-bound== = **算力受限**（Prefill）；==memory-bandwidth-bound== = **显存带宽受限**（Decode）。',
      steps: ['白话：Speedup = T_seq / T_par（串行总时长除以并行关键路径）；Prefill 并行算 prompt 吃算力，Decode 逐个读 KV Cache 吃显存带宽。'],
    },
    {
      id: 'V09', group: 'vocab', badge: '高频词 #09', topic: 'L15–L16 集合通信原语',
      question: 'Broadcast / Reduce / Scatter / Gather / AllGather / AllReduce',
      enAnswer: '**Broadcast/Reduce**: ==1-to-all copy / all-to-1 sum== | **Scatter/Gather**: ==1-to-all split / all-to-1 collect==\n**AllGather**: ==all get full concat== | **AllReduce**: ==all get global sum==',
      steps: ['白话：不带 All 结果只在 Root 一台（Scatter 分块、Gather 收块）；带 All 人手一份（AllGather 拼全向量，AllReduce 算完全局和再发给所有人）。'],
    },
  ];

  const COURSES = {
    CSC5036: {
      code: 'CSC5036',
      storageKey: STORAGE_KEY,
      eyebrow: 'CSC5036 · 核心简答 / 样卷 Q1–Q5 / 样卷延伸 / 高频词 / L02–L17',
      title: 'CSC5036 考前极简速背卡',
      searchPlaceholder: '搜索考点/关键词…',
      groups: GROUPS,
      pitfalls: PITFALLS,
      items: ITEMS,
    },
    DDA5001: {
      code: 'DDA5001',
      storageKey: DDA5001_STORAGE_KEY,
      eyebrow: 'DDA5001 · SLU 骨架 / 计算推导 / 高频词',
      title: 'DDA5001 考前极简速背卡',
      searchPlaceholder: '搜索考点/关键词…',
      groups: DDA5001_GROUPS,
      pitfalls: DDA5001_PITFALLS,
      items: DDA5001_ITEMS,
    },
  };

  const COURSE_ORDER = ['CSC5036', 'DDA5001'];

  const createEmptyMasteredMap = () => ({
    CSC5036: new Set(),
    DDA5001: new Set(),
  });

  let STATE = {
    course: 'CSC5036',
    group: 'all',
    search: '',
    onlyUnmastered: false,
    revealAll: false,
    revealedIds: new Set(),
    detailIds: new Set(),
    masteredIds: new Set(),
    masteredByCourse: createEmptyMasteredMap(),
  };

  let deps = {
    esc: (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    toast: null,
    renderInlineMd: null,
    latexToPlainText: null,
  };

  function getActiveCourse() {
    return COURSES[STATE.course] || COURSES.CSC5036;
  }

  function syncActiveMastered() {
    const code = getActiveCourse().code;
    if (!STATE.masteredByCourse[code]) STATE.masteredByCourse[code] = new Set();
    STATE.masteredIds = STATE.masteredByCourse[code];
    return STATE.masteredIds;
  }

  function formatRich(raw) {
    const s = String(raw ?? '');
    if (typeof deps.renderInlineMd === 'function' && /\$[^$\n]+\$/.test(s)) {
      return deps.renderInlineMd(s)
        .replace(/<mark class="md-mark">/g, '<mark class="rc-kw">')
        .replace(/==((?:(?!==)[^\n])+)==/g, '<mark class="rc-kw">$1</mark>');
    }
    let out = deps.esc(s);
    out = out.replace(/==((?:(?!==)[^\n])+)==/g, '<mark class="rc-kw">$1</mark>');
    out = out.replace(/\*\*((?:(?!\*\*)[^\n])+)\*\*/g, '<strong>$1</strong>');
    return out;
  }

  function formatFormula(raw) {
    const out = formatRich(raw);
    return /class="katex"|<math[\s>]/.test(out) ? out : `<code>${out}</code>`;
  }

  function plainMath(tex) {
    let s = String(tex ?? '')
      .replace(/\\hat\{([^{}]+)\}/g, '$1\u0302')
      .replace(/\\\|/g, '‖')
      .replace(/\\[,;:!]/g, ' ');
    const nested = '([^{}]*(?:\\{[^{}]*(?:\\{[^{}]*\\}[^{}]*)*\\}[^{}]*)*)';
    const fracRe = new RegExp(`\\\\frac\\s*\\{${nested}\\}\\s*\\{${nested}\\}`, 'g');
    const sqrtRe = new RegExp(`\\\\sqrt\\s*\\{${nested}\\}`, 'g');
    for (let i = 0; i < 3; i += 1) {
      const next = s.replace(fracRe, '($1)/($2)').replace(sqrtRe, '√($1)');
      if (next === s) break;
      s = next;
    }
    return typeof deps.latexToPlainText === 'function' ? deps.latexToPlainText(s) : s;
  }

  function stripMarkers(raw) {
    return String(raw || '')
      .replace(/\$\$([\s\S]+?)\$\$/g, (_, tex) => plainMath(tex))
      .replace(/\\\[([\s\S]+?)\\\]/g, (_, tex) => plainMath(tex))
      .replace(/\\\((.+?)\\\)/g, (_, tex) => plainMath(tex))
      .replace(/\$([^$\n]+)\$/g, (_, tex) => plainMath(tex))
      .replace(/==((?:(?!==)[^\n])+)==/g, '$1')
      .replace(/\*\*([^*\n]+)\*\*/g, '$1');
  }

  function loadMastered(courseCode) {
    const targets = courseCode && COURSES[courseCode] ? [COURSES[courseCode]] : COURSE_ORDER.map((c) => COURSES[c]);
    targets.forEach((cfg) => {
      try {
        const raw = global.localStorage?.getItem?.(cfg.storageKey);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.mastered)) {
          STATE.masteredByCourse[cfg.code] = new Set(parsed.mastered.map(String));
        }
      } catch {}
    });
    syncActiveMastered();
  }

  function saveMastered(courseCode) {
    const cfg = COURSES[courseCode || getActiveCourse().code] || getActiveCourse();
    const set = STATE.masteredByCourse[cfg.code] || new Set();
    try {
      global.localStorage?.setItem?.(cfg.storageKey, JSON.stringify({
        mastered: [...set],
      }));
    } catch {}
  }

  function setCourse(courseCode, initialGroup = '') {
    const cfg = COURSES[String(courseCode || '').toUpperCase()];
    if (!cfg) return false;
    const changed = STATE.course !== cfg.code;
    STATE.course = cfg.code;
    syncActiveMastered();
    if (changed) {
      STATE.group = 'all';
      STATE.search = '';
      STATE.revealAll = false;
      STATE.revealedIds.clear();
      STATE.detailIds.clear();
    }
    if (initialGroup && cfg.groups.some((g) => g.id === initialGroup)) {
      STATE.group = initialGroup;
    }
    return true;
  }

  function getCourse() {
    return getActiveCourse().code;
  }

  function matchesGroup(cfg, item, groupId) {
    if (!groupId || groupId === 'all') return true;
    const grp = cfg.groups.find((g) => g.id === groupId);
    if (grp && typeof grp.filter === 'function') return grp.filter(item);
    return item.group === groupId;
  }

  function getFilteredItems() {
    const cfg = getActiveCourse();
    const mastered = syncActiveMastered();
    const q = STATE.search.trim().toLowerCase();
    return cfg.items.filter((item) => {
      if (!matchesGroup(cfg, item, STATE.group)) return false;
      if (STATE.onlyUnmastered && mastered.has(item.id)) return false;
      if (!q) return true;
      const hay = [
        item.id,
        item.badge,
        item.source || '',
        item.topic,
        item.question,
        stripMarkers(item.enAnswer),
        item.formula || '',
        item.zhNote || '',
        ...(item.steps || []),
      ].join('\n').toLowerCase();
      return hay.includes(q);
    });
  }

  function countForGroup(groupId) {
    const cfg = getActiveCourse();
    if (groupId === 'all') return cfg.items.length;
    return cfg.items.filter((it) => matchesGroup(cfg, it, groupId)).length;
  }

  function renderPanelHtml() {
    const esc = deps.esc;
    const cfg = getActiveCourse();
    const mastered = syncActiveMastered();
    const filtered = getFilteredItems();
    const masteredCount = cfg.items.filter((it) => mastered.has(it.id)).length;
    const courseTabsHtml = COURSE_ORDER.map((code) => {
      const c = COURSES[code];
      const on = cfg.code === code ? ' on' : '';
      return `<button type="button" class="st-chip rc-course-btn${on}" data-rc-course="${esc(code)}">${esc(code)} <span class="rc-chip-n">${c.items.length}</span></button>`;
    }).join('');
    const chipsHtml = cfg.groups.map((g) => {
      const on = STATE.group === g.id ? ' on' : '';
      return `<button type="button" class="st-chip${on}" data-rc-group="${esc(g.id)}">${esc(g.label)} <span class="rc-chip-n">${countForGroup(g.id)}</span></button>`;
    }).join('');

    const pitfallHtml = cfg.pitfalls.map((p) => `<span class="rc-pit-item" title="${esc(p.note || '')}"><s>${esc(p.bad)}</s>→<b>${esc(p.good)}</b></span>`).join('');

    const cardsHtml = filtered.length ? filtered.map((item) => {
      const isMastered = mastered.has(item.id);
      const isShown = STATE.revealAll || STATE.revealedIds.has(item.id);
      const hasDetail = Array.isArray(item.steps) && item.steps.length > 0;
      const isDetailOpen = hasDetail && STATE.detailIds.has(item.id);
      const detailHtml = hasDetail
        ? `<div class="rc-detail-wrap">
            <div class="rc-detail-head">
              <button type="button" class="hw-mini rc-detail-btn" data-rc-detail="${esc(item.id)}" aria-expanded="${isDetailOpen ? 'true' : 'false'}">${isDetailOpen ? '▾ 收起步骤/模板' : `▸ 展开步骤/模板 (${item.steps.length})`}</button>
              ${isDetailOpen ? `<button type="button" class="hw-mini rc-copy-steps-btn" data-rc-copy-steps="${esc(item.id)}" title="复制步骤/模板">复制步骤</button>` : ''}
            </div>
            ${isDetailOpen ? `<ol class="rc-steps rc-detail">${item.steps.map((st) => `<li>${formatRich(st)}</li>`).join('')}</ol>` : ''}
          </div>`
        : '';
      return `<article class="rc-card${isMastered ? ' is-mastered' : ''}${isShown ? ' is-open' : ''}" data-rc-card="${esc(item.id)}">
        <div class="rc-card-hd">
          <div class="rc-card-meta">
            <span class="hw-code">${esc(item.badge)}</span>
            ${item.source ? `<span class="rc-src ${item.source.startsWith('样卷考过') ? 'is-sample' : 'is-ext'}">${esc(item.source)}</span>` : ''}
            <span class="st-tag">${esc(item.topic)}</span>
          </div>
          <div class="rc-card-ops">
            <button type="button" class="hw-mini${isMastered ? ' rc-done-btn' : ''}" data-rc-master="${esc(item.id)}">${isMastered ? '✓ 已会' : '已会'}</button>
            <button type="button" class="hw-mini" data-rc-toggle="${esc(item.id)}">${isShown ? '收起' : '展开'}</button>
          </div>
        </div>
        <div class="rc-q">${formatRich(item.question)}</div>
        ${isShown ? `<div class="rc-ans">
          <div class="rc-en-row">
            <div class="rc-en">${formatRich(item.enAnswer)}</div>
            <button type="button" class="hw-mini rc-copy-btn" data-rc-copy="${esc(item.id)}" title="复制极简英文作答">复制</button>
          </div>
          ${item.formula ? `<div class="rc-formula">${formatFormula(item.formula)}</div>` : ''}
          ${item.zhNote ? `<div class="rc-zh">${esc(item.zhNote)}</div>` : ''}
          ${detailHtml}
        </div>` : `<button type="button" class="rc-mask" data-rc-toggle="${esc(item.id)}">点击展开极简骨架</button>`}
      </article>`;
    }).join('') : '<div class="st-empty">无匹配卡片</div>';

    return {
      courseCode: cfg.code,
      eyebrowText: cfg.eyebrow,
      titleText: cfg.title,
      metaText: `${cfg.code} · ${cfg.items.length} 卡 · 已会 ${masteredCount} · 显示 ${filtered.length}`,
      html: `<div class="rc-wrap">
        <div class="rc-courses" role="tablist" aria-label="切换课程速背卡">${courseTabsHtml}</div>
        <div class="rc-pitfalls" role="note" aria-label="考场英文避坑提醒">
          <span class="rc-pit-title">⚠ 避坑：</span>${pitfallHtml}
        </div>
        <div class="rc-toolbar">
          <div class="rc-chips">${chipsHtml}</div>
          <div class="rc-actions-bar">
            <input type="search" class="st-inp rc-search" id="rcSearchInput" value="${esc(STATE.search)}" placeholder="${esc(cfg.searchPlaceholder)}" aria-label="搜索速背卡">
            <button type="button" class="st-chip${STATE.onlyUnmastered ? ' on' : ''}" id="rcOnlyUnmastered">未会 (${cfg.items.length - masteredCount})</button>
            <button type="button" class="btn sm" id="rcToggleAllBtn">${STATE.revealAll ? '全部收起' : '全部展开'}</button>
            ${masteredCount ? '<button type="button" class="hw-mini" id="rcResetMasterBtn" title="清空已会记录">重置</button>' : ''}
          </div>
        </div>
        <div class="rc-list">${cardsHtml}</div>
      </div>`,
    };
  }

  function renderIntoDom() {
    const doc = global.document;
    if (!doc) return;
    const body = doc.getElementById('reciteModalBody');
    const meta = doc.getElementById('reciteModalMeta');
    const titleEl = doc.getElementById('reciteModalTitle');
    const eyebrowEl = doc.getElementById('reciteModalEyebrow') || doc.querySelector('#reciteModal .rc-head .hw-code');
    if (!body) return;
    const prevScroll = body.scrollTop;
    const activeId = doc.activeElement?.id;
    const selStart = doc.activeElement?.selectionStart;
    const res = renderPanelHtml();
    if (eyebrowEl) eyebrowEl.textContent = res.eyebrowText;
    if (titleEl) titleEl.textContent = res.titleText;
    if (meta) meta.textContent = res.metaText;
    body.innerHTML = res.html;
    body.scrollTop = prevScroll;
    if (activeId === 'rcSearchInput') {
      const inp = doc.getElementById('rcSearchInput');
      if (inp) {
        inp.focus();
        if (typeof selStart === 'number') inp.setSelectionRange?.(selStart, selStart);
      }
    }
  }

  function openModal(initialGroup = '', courseCode = '') {
    const doc = global.document;
    if (!doc) return;
    const modal = doc.getElementById('reciteModal');
    if (!modal) return;
    if (initialGroup && typeof initialGroup === 'object') {
      const opts = initialGroup;
      if (opts.course) setCourse(opts.course, opts.group || '');
      else if (opts.group && getActiveCourse().groups.some((g) => g.id === opts.group)) STATE.group = opts.group;
    } else {
      if (courseCode) setCourse(courseCode, initialGroup);
      else if (initialGroup && getActiveCourse().groups.some((g) => g.id === initialGroup)) {
        STATE.group = initialGroup;
      }
    }
    renderIntoDom();
    modal.classList.add('open');
    modal.setAttribute('aria-hidden', 'false');
  }

  function closeModal() {
    const doc = global.document;
    if (!doc) return;
    const modal = doc.getElementById('reciteModal');
    if (!modal) return;
    modal.classList.remove('open');
    modal.setAttribute('aria-hidden', 'true');
  }

  function handleAction(target) {
    if (!target || typeof target.closest !== 'function') return false;
    const cfg = getActiveCourse();
    const courseBtn = target.closest('[data-rc-course]');
    if (courseBtn) {
      if (setCourse(courseBtn.dataset.rcCourse || '')) {
        renderIntoDom();
      }
      return true;
    }
    const grpBtn = target.closest('[data-rc-group]');
    if (grpBtn) {
      STATE.group = grpBtn.dataset.rcGroup || 'all';
      renderIntoDom();
      return true;
    }
    if (target.closest('#rcOnlyUnmastered')) {
      STATE.onlyUnmastered = !STATE.onlyUnmastered;
      renderIntoDom();
      return true;
    }
    if (target.closest('#rcToggleAllBtn')) {
      STATE.revealAll = !STATE.revealAll;
      if (!STATE.revealAll) {
        STATE.revealedIds.clear();
        STATE.detailIds.clear();
      }
      renderIntoDom();
      return true;
    }
    if (target.closest('#rcResetMasterBtn')) {
      syncActiveMastered().clear();
      saveMastered(cfg.code);
      renderIntoDom();
      return true;
    }
    const masterBtn = target.closest('[data-rc-master]');
    if (masterBtn) {
      const id = masterBtn.dataset.rcMaster;
      if (id) {
        const mastered = syncActiveMastered();
        if (mastered.has(id)) mastered.delete(id);
        else mastered.add(id);
        saveMastered(cfg.code);
        renderIntoDom();
      }
      return true;
    }
    const toggleBtn = target.closest('[data-rc-toggle]');
    if (toggleBtn) {
      const id = toggleBtn.dataset.rcToggle;
      if (id) {
        if (STATE.revealAll) {
          STATE.revealAll = false;
          STATE.revealedIds = new Set(cfg.items.map((it) => it.id));
          STATE.revealedIds.delete(id);
        } else if (STATE.revealedIds.has(id)) {
          STATE.revealedIds.delete(id);
        } else {
          STATE.revealedIds.add(id);
        }
        renderIntoDom();
      }
      return true;
    }
    const detailBtn = target.closest('[data-rc-detail]');
    if (detailBtn) {
      const id = detailBtn.dataset.rcDetail;
      if (id) {
        if (STATE.detailIds.has(id)) STATE.detailIds.delete(id);
        else STATE.detailIds.add(id);
        renderIntoDom();
      }
      return true;
    }
    const copyBtn = target.closest('[data-rc-copy],[data-rc-copy-steps]');
    if (copyBtn) {
      const isSteps = copyBtn.hasAttribute('data-rc-copy-steps');
      const itemId = isSteps ? copyBtn.dataset.rcCopySteps : copyBtn.dataset.rcCopy;
      const item = cfg.items.find((it) => it.id === itemId);
      const text = isSteps
        ? (item?.steps || []).map((st) => stripMarkers(st)).filter(Boolean).join('\n')
        : stripMarkers(item?.enAnswer || '');
      if (text) {
        const prevLabel = copyBtn.dataset.origLabel || copyBtn.textContent || '复制';
        copyBtn.dataset.origLabel = prevLabel;
        const doCopy = typeof global.copyTextToClipboard === 'function'
          ? global.copyTextToClipboard(text, copyBtn)
          : (global.navigator?.clipboard?.writeText ? global.navigator.clipboard.writeText(text).then(() => true, () => false) : Promise.resolve(false));
        doCopy.then((ok) => {
          deps.toast?.(ok ? (isSteps ? '已复制步骤/模板' : '已复制极简英文作答') : '复制失败');
          if (!ok) return;
          copyBtn.textContent = '已复制';
          setTimeout(() => { copyBtn.textContent = prevLabel; }, 1400);
        });
      }
      return true;
    }
    return false;
  }

  function init(options = {}) {
    if (typeof options.esc === 'function') deps.esc = options.esc;
    if (typeof options.toast === 'function') deps.toast = options.toast;
    if (typeof options.renderInlineMd === 'function') deps.renderInlineMd = options.renderInlineMd;
    if (typeof options.latexToPlainText === 'function') deps.latexToPlainText = options.latexToPlainText;
    loadMastered();
    const doc = global.document;
    if (!doc) return;
    const modal = doc.getElementById('reciteModal');
    if (modal && !modal.dataset.rcBound) {
      modal.dataset.rcBound = '1';
      modal.addEventListener('click', (e) => {
        if (e.target === modal || e.target.closest?.('#reciteModalClose')) {
          closeModal();
          return;
        }
        handleAction(e.target);
      });
      modal.addEventListener('input', (e) => {
        const inp = e.target.closest?.('#rcSearchInput');
        if (!inp) return;
        STATE.search = inp.value || '';
        renderIntoDom();
      });
    }
  }

  function resetStateForTest() {
    STATE = {
      course: 'CSC5036',
      group: 'all',
      search: '',
      onlyUnmastered: false,
      revealAll: false,
      revealedIds: new Set(),
      detailIds: new Set(),
      masteredIds: new Set(),
      masteredByCourse: createEmptyMasteredMap(),
    };
    syncActiveMastered();
  }

  global.StudyRecite = {
    STORAGE_KEY,
    DDA5001_STORAGE_KEY,
    GROUPS,
    PITFALLS,
    ITEMS,
    COURSES,
    COURSE_ORDER,
    init,
    openModal,
    closeModal,
    setCourse,
    getCourse,
    renderPanelHtml,
    renderIntoDom,
    handleAction,
    getFilteredItems,
    loadMastered,
    saveMastered,
    setState(patch = {}) {
      if (typeof patch.course === 'string') setCourse(patch.course);
      if (typeof patch.group === 'string') STATE.group = patch.group;
      if (typeof patch.search === 'string') STATE.search = patch.search;
      if (typeof patch.onlyUnmastered === 'boolean') STATE.onlyUnmastered = patch.onlyUnmastered;
      if (typeof patch.revealAll === 'boolean') STATE.revealAll = patch.revealAll;
      if (Array.isArray(patch.revealedIds)) STATE.revealedIds = new Set(patch.revealedIds);
      if (Array.isArray(patch.detailIds)) STATE.detailIds = new Set(patch.detailIds);
      if (Array.isArray(patch.masteredIds)) {
        const code = getActiveCourse().code;
        STATE.masteredByCourse[code] = new Set(patch.masteredIds);
        syncActiveMastered();
      }
    },
    getState() {
      const mastered = syncActiveMastered();
      return {
        ...STATE,
        revealedIds: [...STATE.revealedIds],
        detailIds: [...STATE.detailIds],
        masteredIds: [...mastered],
        masteredByCourse: {
          CSC5036: [...STATE.masteredByCourse.CSC5036],
          DDA5001: [...STATE.masteredByCourse.DDA5001],
        },
      };
    },
    resetStateForTest,
  };
})(typeof window !== 'undefined' ? window : globalThis);
