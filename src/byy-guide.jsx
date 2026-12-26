import React, { useState, useEffect } from 'react';

/* v3.9.0：产品内新手引导与页面内提示（按需加载，不占首屏体积）
   文案集中管理；状态写入 gaokao_ 本地键；不请求网络、不阻塞学习与更新检查。 */
const BYY_ONBOARD_KEY = 'gaokao_onboarding_done';
const BYY_TIP_PREFIX = 'gaokao_tip_seen_';
const BYY_GUIDE_COPY = {
  onboarding: [
    { id: 'tasks', text: '每天先完成今日任务：新词 + 待复习 + 错词，预计用时已算好。', btn: '开始' },
    { id: 'mastery', text: '答题后选「认识 / 模糊 / 不认识」，系统会据此安排下次复习。', btn: '知道了' },
    { id: 'listen', text: '听读支持后台播放，锁屏和系统「正在播放」都能控制播放。', btn: '去试试', go: 'listen' }
  ],
  tips: {
    listen: { id: 'listen', text: '听读时切到后台或锁屏不会中断，可以在系统「正在播放」控制播放。', btn: '知道了' }
  }
};

export function ByyOnboarding({ onGo }) {
  const [step, setStep] = useState(function () {
    try { return localStorage.getItem(BYY_ONBOARD_KEY) === '1' ? -1 : 0; } catch (e) { return 0; }
  });
  if (step < 0 || step >= BYY_GUIDE_COPY.onboarding.length) return null;
  const cur = BYY_GUIDE_COPY.onboarding[step];
  const finish = function (goSection) {
    try {
      localStorage.setItem(BYY_ONBOARD_KEY, '1');
      if (goSection === 'listen') localStorage.setItem(BYY_TIP_PREFIX + 'listen', '1');
    } catch (e) {}
    setStep(-1);
    if (goSection && onGo) onGo(goSection);
  };
  return (
    <div className="byyOnboardMask" role="dialog" aria-label="新手引导">
      <div className="byyOnboardCard">
        <div className="byyOnboardHead">
          <span className="byyOnboardStep">第 {step + 1} / {BYY_GUIDE_COPY.onboarding.length} 步</span>
          <button type="button" className="byyOnboardSkip" onClick={() => finish(null)}>跳过</button>
        </div>
        <p className="byyOnboardText">{cur.text}</p>
        <div className="byyOnboardDots">
          {BYY_GUIDE_COPY.onboarding.map(function (s, i) {
            return <span key={s.id} className={'byyDot' + (i === step ? ' on' : '')} />;
          })}
        </div>
        <div className="byyOnboardActions">
          {step > 0 && <button type="button" className="byyOnboardGhost" onClick={() => setStep(step - 1)}>上一步</button>}
          <button type="button" className="byyOnboardPrimary" onClick={() => {
            if (step === BYY_GUIDE_COPY.onboarding.length - 1) finish(cur.go || null);
            else setStep(step + 1);
          }}>{cur.btn}</button>
        </div>
        <button type="button" className="byyOnboardNever" onClick={() => finish(null)}>不再提示</button>
      </div>
    </div>
  );
}

export function ByyTip({ tipId }) {
  const cfg = BYY_GUIDE_COPY.tips[tipId];
  const [shown, setShown] = useState(false);
  useEffect(function () {
    if (!cfg) return;
    try {
      if (localStorage.getItem(BYY_TIP_PREFIX + cfg.id)) return;
      localStorage.setItem(BYY_TIP_PREFIX + cfg.id, '1');
      setShown(true);
    } catch (e) { setShown(true); }
  }, [tipId]);
  if (!cfg || !shown) return null;
  return (
    <div className="byyTipBar" role="status">
      <span className="byyTipText">{cfg.text}</span>
      <div className="byyTipActions">
        <button type="button" onClick={() => setShown(false)}>{cfg.btn}</button>
        <button type="button" className="byyTipNever" onClick={() => {
          try { localStorage.setItem(BYY_TIP_PREFIX + cfg.id, 'never'); } catch (e) {}
          setShown(false);
        }}>不再提示</button>
      </div>
    </div>
  );
}
