import React from 'react';
import {AbsoluteFill, Sequence, interpolate, spring, useCurrentFrame, useVideoConfig} from 'remotion';

// 基于 2026-11-23 心相印抽纸定稿（ShareBig.tsx）参数化重构的通用带货字幕组件：
// 保留 1080x1920 顶部 104/124px 粗体白字 + 深棕描边 + #F2B544 琥珀荧光划线 + 白底琥珀边胶囊标签，
// 将写死的角标、品牌签、底部注释全部改为外部 JSON props 注入，并新增左上角合规 AI 声明小字位。
const SANS = '"PingFang SC","Hiragino Sans GB","Noto Sans CJK SC",sans-serif';
const INK = '#3E2C1F'; // 来源：沿用 11-23 心相印 ShareBig.tsx 暖棕深色文字
const WHITE = '#FFFFFF';
const DEFAULT_ACCENT = '#F2B544'; // 来源：沿用 11-23 心相印 ShareBig.tsx 琥珀强调色
const OUTLINE = 'rgba(46,30,18,0.92)'; // 来源：沿用 11-23 心相印 ShareBig.tsx 描边色
const FPS = 30; // 来源：沿用 11-23 心相印 ShareBig.tsx 30fps

const buildStyles = (accent: string): Record<string, React.CSSProperties> => ({
  // 字幕叠层定位：位于 headerText (top: 130, 含下划线约至 y=215) 下方，留出 55px 呼吸间距
  stack: {position: 'absolute', left: 60, right: 60, top: 270, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 34}, // 来源：沿用 ShareBig.tsx top=270 位置
  line: {
    fontFamily: SANS,
    fontWeight: 800,
    fontSize: 104, // 来源：沿用 ShareBig.tsx 主字幕 104px
    lineHeight: 1.18,
    color: WHITE,
    letterSpacing: 2,
    textAlign: 'center',
    WebkitTextStroke: `14px ${OUTLINE}`, // 来源：沿用 ShareBig.tsx 14px 粗描边保证浅色背景可读
    paintOrder: 'stroke fill',
    textShadow: '0 6px 22px rgba(30,20,12,0.45)',
    textWrap: 'balance' as unknown as undefined,
  },
  markSpan: {
    backgroundImage: `linear-gradient(${accent}, ${accent})`,
    backgroundRepeat: 'no-repeat',
    backgroundPosition: '0 88%',
    padding: '0 10px',
    WebkitBoxDecorationBreak: 'clone',
    boxDecorationBreak: 'clone',
  } as React.CSSProperties,
  tag: {
    display: 'flex',
    alignItems: 'center',
    gap: 22,
    background: WHITE,
    borderRadius: 999,
    padding: '16px 44px',
    fontFamily: SANS,
    fontWeight: 700,
    fontSize: 54, // 来源：沿用 ShareBig.tsx 卖点胶囊 54px
    color: INK,
    letterSpacing: 3,
    boxShadow: '0 10px 30px rgba(30,20,12,0.28)',
    border: `4px solid ${accent}`,
  },
  dot: {width: 12, height: 12, borderRadius: 6, background: accent},
  noteText: {
    background: 'rgba(255,255,255,0.94)',
    borderRadius: 999,
    padding: '10px 30px',
    fontFamily: SANS,
    fontWeight: 600,
    fontSize: 38, // 来源：沿用 ShareBig.tsx 底部注释 38px
    color: INK,
    letterSpacing: 2,
  },
  scrim: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    height: 900, // 来源：沿用 ShareBig.tsx 顶部渐变压暗高度
    background: 'linear-gradient(180deg, rgba(30,22,16,0.50) 0%, rgba(30,22,16,0.28) 55%, rgba(30,22,16,0) 100%)',
  },
  // 合规 AI 声明小字位：放在左上角 header (top: 130) 正上方 y=72..114，与角标留 16px 间距，零遮挡
  aiBadgeWrap: {position: 'absolute', left: 72, top: 72, zIndex: 5},
  aiBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 8,
    background: 'rgba(22,16,12,0.58)',
    border: '1px solid rgba(255,255,255,0.24)',
    borderRadius: 999,
    padding: '6px 18px',
    fontFamily: SANS,
    fontWeight: 600,
    fontSize: 24, // 来源：1080x1920 竖屏左上角辅助声明小字，约为角标 46px 的一半，手机端清晰且不抢主字幕
    lineHeight: 1.2,
    color: 'rgba(255,255,255,0.94)',
    letterSpacing: 1.5,
  },
  aiDot: {width: 8, height: 8, borderRadius: 4, background: accent, flexShrink: 0},
  header: {position: 'absolute', left: 72, top: 130}, // 来源：沿用 ShareBig.tsx 角标位置
  headerText: {
    fontFamily: SANS,
    fontWeight: 700,
    fontSize: 46, // 来源：沿用 ShareBig.tsx 角标字号
    color: WHITE,
    letterSpacing: 8,
    WebkitTextStroke: `6px ${OUTLINE}`,
    paintOrder: 'stroke fill',
  },
  signBox: {display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14},
  signBar: {width: 90, height: 5, background: accent, borderRadius: 3},
  signText: {
    fontFamily: SANS,
    fontWeight: 700,
    fontSize: 56, // 来源：沿用 ShareBig.tsx 品牌签字号
    color: WHITE,
    letterSpacing: 10,
    WebkitTextStroke: `8px ${OUTLINE}`,
    paintOrder: 'stroke fill',
  },
  underline: {marginTop: 4},
  // 调试段号移至右上角，避免与左上角 AI 声明/角标重叠
  label: {
    position: 'absolute',
    right: 24,
    top: 72,
    fontFamily: SANS,
    fontWeight: 700,
    fontSize: 34,
    color: '#fff',
    background: 'rgba(0,0,0,0.62)',
    padding: '6px 18px',
    borderRadius: 10,
    zIndex: 10,
  },
});

export type ShareDaihuoProps = {
  lines: string[];
  durs: number[];
  headerText?: string;
  headerSegments?: number;
  signText?: string;
  noteText?: string;
  aiNotice?: string | null;
  accentColor?: string;
  hookAt?: number;
  emph?: string;
  emphs?: (string | null)[];
  labels?: boolean;
  tags?: (string[] | null)[];
  names?: string[];
  noteAt?: number;
  signAt?: number;
  previewBackdrop?: string;
};

const useIn = (delay: number, len: number) => {
  const f = useCurrentFrame();
  return interpolate(f - delay, [0, len], [0, 1], {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'});
};

const usePop = (delay: number) => {
  const f = useCurrentFrame();
  const {fps} = useVideoConfig();
  return spring({frame: f - delay, fps, config: {damping: 11, stiffness: 170}}); // 来源：沿用 ShareBig.tsx 弹性参数
};

const Line: React.FC<{
  text: string;
  dur: number;
  hook?: boolean;
  emph?: string | null;
  accent: string;
  ST: Record<string, React.CSSProperties>;
}> = ({text, dur, hook = false, emph, accent, ST}) => {
  const f = useCurrentFrame();
  const {fps} = useVideoConfig();
  const p = usePop(0);
  const hp = spring({frame: f, fps, config: {damping: 9, stiffness: 260}}); // 来源：沿用 ShareBig.tsx 首屏钩子弹性
  const out = interpolate(f, [Math.max(0, dur - 4), dur], [1, 0], {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'});
  const mk = interpolate(f, [4, 12], [0, 1], {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'});
  const body = text.replace(/，(?=.)/g, '，\n');
  if (hook) {
    const parts = emph && body.includes(emph) ? body.split(emph) : [body];
    return (
      <div style={{opacity: out, transform: `scale(${1.15 - 0.15 * hp})`, position: 'relative'}}>
        <div style={{...ST.line, fontSize: 124, whiteSpace: 'pre-line'}}>{/* 来源：沿用 ShareBig.tsx 首屏 124px */}
          {parts.map((t, i) => (
            <React.Fragment key={i}>
              {i > 0 && <span style={{color: accent}}>{emph}</span>}
              {t}
            </React.Fragment>
          ))}
        </div>
      </div>
    );
  }
  // 非首屏字幕已自带 #F2B544 琥珀荧光底划线，文字保持纯白+深描边，避免同色字踩在荧光底上发暗
  return (
    <div style={{opacity: Math.min(1, p) * out, transform: `scale(${0.82 + 0.18 * p})`, position: 'relative', isolation: 'isolate'}}>
      <div style={ST.line}>
        <span style={{...ST.markSpan, backgroundSize: `${mk * 100}% 32%`, whiteSpace: 'pre-line'}}>{body}</span>
      </div>
    </div>
  );
};

const Tag: React.FC<{items: string[]; ST: Record<string, React.CSSProperties>}> = ({items, ST}) => {
  const p = usePop(5); // 来源：沿用 ShareBig.tsx 晚 5 帧弹入
  return (
    <div style={{opacity: Math.min(1, p * 1.5), transform: `scale(${0.6 + 0.4 * p})`}}>
      <div style={ST.tag}>
        {items.map((t, i) => (
          <React.Fragment key={`${t}-${i}`}>
            {i > 0 && <span style={ST.dot} />}
            {t}
          </React.Fragment>
        ))}
      </div>
    </div>
  );
};

const Note: React.FC<{text: string; ST: Record<string, React.CSSProperties>}> = ({text, ST}) => {
  const p = useIn(10, 8);
  return (
    <div style={{opacity: p}}>
      <div style={ST.noteText}>{text}</div>
    </div>
  );
};

const Header: React.FC<{text: string; accent: string; ST: Record<string, React.CSSProperties>}> = ({text, accent, ST}) => {
  const p = useIn(0, 10);
  const draw = interpolate(useCurrentFrame(), [5, 20], [1, 0], {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'});
  return (
    <div style={{...ST.header, opacity: p}}>
      <div style={ST.headerText}>{text}</div>
      <svg width={400} height={26} style={ST.underline} viewBox="0 0 250 18">
        <path
          d="M2 11 C 60 4, 120 15, 180 8 S 240 9, 248 7"
          fill="none"
          stroke={accent}
          strokeWidth={4}
          strokeLinecap="round"
          pathLength={1}
          strokeDasharray={1}
          strokeDashoffset={draw}
        />
      </svg>
    </div>
  );
};

const Sign: React.FC<{text: string; ST: Record<string, React.CSSProperties>}> = ({text, ST}) => {
  const p = usePop(4);
  return (
    <div style={{...ST.signBox, opacity: Math.min(1, p), transform: `scale(${0.8 + 0.2 * p})`}}>
      <div style={ST.signBar} />
      <div style={ST.signText}>{text}</div>
    </div>
  );
};

const AiBadge: React.FC<{text: string; ST: Record<string, React.CSSProperties>}> = ({text, ST}) => (
  <div style={ST.aiBadgeWrap}>
    <div style={ST.aiBadge}>
      <span style={ST.aiDot} />
      <span>{text}</span>
    </div>
  </div>
);

const Label: React.FC<{n: number; name: string; ST: Record<string, React.CSSProperties>}> = ({n, name, ST}) => (
  <div style={ST.label}>
    段{n} {name}
  </div>
);

export const ShareDaihuo: React.FC<ShareDaihuoProps> = ({
  lines,
  durs,
  headerText = 'DAILY · 日常好物',
  headerSegments = 2, // 来源：沿用 ShareBig.tsx 前两段展示左上角主题角标
  signText = '',
  noteText = '',
  aiNotice = '该视频为AI配音 非本人发声',
  accentColor = DEFAULT_ACCENT,
  labels = false,
  tags = [],
  names = [],
  noteAt,
  signAt,
  hookAt = 0,
  emph,
  emphs = [],
  previewBackdrop,
}) => {
  const ST = React.useMemo(() => buildStyles(accentColor), [accentColor]);
  const starts = durs.reduce<number[]>((a, _d, i) => [...a, i ? a[i - 1] + durs[i - 1] : 0], []);
  const F = (s: number) => Math.round(s * FPS);
  const headerDurSec = durs.slice(0, Math.max(1, headerSegments)).reduce((a, b) => a + b, 0);
  const resolvedNoteAt = noteAt !== undefined ? noteAt : (noteText && lines.length >= 2 ? lines.length - 2 : -1);
  const resolvedSignAt = signAt !== undefined ? signAt : (signText && lines.length >= 1 ? lines.length - 1 : -1);

  return (
    <AbsoluteFill style={previewBackdrop ? {background: previewBackdrop} : undefined}>
      <div style={ST.scrim} />
      {aiNotice ? <AiBadge text={aiNotice} ST={ST} /> : null}
      {headerText && headerDurSec > 0 ? (
        <Sequence from={0} durationInFrames={F(headerDurSec)} layout="none">
          <Header text={headerText} accent={accentColor} ST={ST} />
        </Sequence>
      ) : null}
      {lines.map((t, i) => {
        const from = F(starts[i]);
        const len = Math.max(1, F(starts[i] + durs[i]) - from);
        const segEmph = emphs[i] !== undefined ? emphs[i] : (i === hookAt ? emph : null);
        const segTags = tags[i];
        return (
          <Sequence key={i} from={from} durationInFrames={len} layout="none">
            <div style={ST.stack}>
              <Line text={t} dur={len} hook={i === hookAt} emph={segEmph} accent={accentColor} ST={ST} />
              {segTags && segTags.length > 0 && <Tag items={segTags} ST={ST} />}
              {i === resolvedNoteAt && noteText ? <Note text={noteText} ST={ST} /> : null}
              {i === resolvedSignAt && signText ? <Sign text={signText} ST={ST} /> : null}
            </div>
            {labels && <Label n={i + 1} name={names[i] || ''} ST={ST} />}
          </Sequence>
        );
      })}
    </AbsoluteFill>
  );
};
