import React from 'react';
import {Composition} from 'remotion';
import {ShareDaihuo, type ShareDaihuoProps} from './ShareDaihuo';

export const Root: React.FC = () => (
  <Composition
    id="ShareDaihuo"
    component={ShareDaihuo}
    durationInFrames={300}
    fps={30}
    width={1080}
    height={1920}
    calculateMetadata={({props}) => {
      const p = props as ShareDaihuoProps;
      const totalSec = (p.durs || []).reduce((a, b) => a + b, 0) || 10;
      return {durationInFrames: Math.max(1, Math.round(totalSec * 30))};
    }}
    defaultProps={{
      lines: [
        '厨房油污擦十遍都不掉，试试这个',
        '加厚珍珠纹，一张顶三张',
        '含去油因子，一擦直接透亮',
        '九块九整整两大包，闭眼囤',
      ],
      durs: [2.4, 2.2, 2.3, 2.6],
      headerText: 'DAILY · 日常好物',
      signText: '毛小宅 · 居家实测',
      noteText: '加厚耐拉 · 破损包赔',
      aiNotice: '该视频为AI配音 非本人发声',
      hookAt: 0,
      emph: '试试这个',
      tags: [null, ['加厚珍珠纹', '大尺寸'], ['温和去油不伤手'], ['9.9元2大包']],
      noteAt: 2,
      signAt: 3,
      labels: false,
    }}
  />
);
