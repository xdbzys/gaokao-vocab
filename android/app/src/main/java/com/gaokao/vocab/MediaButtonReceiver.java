package com.gaokao.vocab;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.KeyEvent;

/**
 * 媒体按钮 / 耳机拔出接收器（v3.9.1 音乐软件式控制改造）
 *
 * 1. ACTION_AUDIO_BECOMING_NOISY：耳机 / 蓝牙拔出 → 立即原生暂停（不依赖 WebView）。
 * 2. ACTION_MEDIA_BUTTON：
 *    - 标准 AVRCP 键（NEXT / PREVIOUS / PLAY / PAUSE / STOP）立即直达 PlayerService；
 *    - HEADSETHOOK / PLAY_PAUSE 按「单击 → 播放/暂停、双击 → 下一句、长按 → 上一句」判定，
 *      基于 ACTION_UP 时长 + 双击窗口，避免单击与长按互相误触发；
 *    - 250ms 同类指令去重，规避 MediaSession 回调与广播双路导致的「一次点击触发两次」。
 */
public class MediaButtonReceiver extends BroadcastReceiver {
    private static final long DOUBLE_TAP_MS = 350L;
    private static final long LONG_PRESS_MS = 650L;
    private static final long DEDUP_MS = 250L;
    private static final long DOWN_FALLBACK_MS = 1200L;

    private static final Object LOCK = new Object();
    private static final Handler H = new Handler(Looper.getMainLooper());

    private static long sHookDownAt = 0L;
    private static long sHookUpAt = 0L;
    private static Runnable sSingleTapTask = null;
    private static Runnable sDownFallbackTask = null;
    private static String sLastSentAction = "";
    private static long sLastSentAt = 0L;
    private static int sLastStdDownCode = -1;
    private static long sLastStdDownAt = 0L;

    private static void cancelPendingLocked() {
        if (sSingleTapTask != null) { H.removeCallbacks(sSingleTapTask); sSingleTapTask = null; }
        if (sDownFallbackTask != null) { H.removeCallbacks(sDownFallbackTask); sDownFallbackTask = null; }
    }

    private static void sendAction(Context context, final String action) {
        synchronized (LOCK) {
            long now = SystemClock.elapsedRealtime();
            if (action.equals(sLastSentAction) && now - sLastSentAt < DEDUP_MS) return;
            sLastSentAction = action;
            sLastSentAt = now;
        }
        try {
            // v3.9.2：服务已在运行时直接同步投递，消除广播↔服务二次跳转与后台启动限制
            PlayerService ps = PlayerService.sInst;
            if (ps != null) {
                ps.handleMediaAction(action);
                return;
            }
            Intent i = new Intent(context, PlayerService.class);
            i.setAction(PlayerService.ACTION_MEDIA);
            i.putExtra(PlayerService.EXTRA_MEDIA_ACTION, action);
            if (android.os.Build.VERSION.SDK_INT >= 26) {
                context.startForegroundService(i);
            } else {
                context.startService(i);
            }
        } catch (Throwable ignored) {}
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        handleMediaButton(context, intent);
    }

    /**
     * v3.9.2：媒体按键手势判定的唯一入口。
     * 广播路径（Manifest receiver，进程未起 / 会话失活）与 MediaSession.Callback.onMediaButtonEvent
     * 路径（会话 active，蓝牙 / 锁屏 / 系统「正在播放」）必须共用本方法，否则 active 会话会
     * 直接把 HEADSETHOOK 映射成 onPlay/onPause，双击与长按永远走不到。
     */
    public static boolean handleMediaButton(Context context, Intent intent) {
        if (context == null || intent == null) return false;
        String act = intent.getAction();
        if (android.media.AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(act)) {
            synchronized (LOCK) { cancelPendingLocked(); }
            sendAction(context, "headset_unplugged");
            return true;
        }
        if (!Intent.ACTION_MEDIA_BUTTON.equals(act)) return false;
        KeyEvent key = intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT);
        if (key == null) return false;

        int code = key.getKeyCode();
        int keyAction = key.getAction();
        long now = SystemClock.elapsedRealtime();

        // 标准 AVRCP 按键：DOWN 立即执行；忽略自动重复，防止连发切很多句
        if (code == KeyEvent.KEYCODE_MEDIA_NEXT
                || code == KeyEvent.KEYCODE_MEDIA_PREVIOUS
                || code == KeyEvent.KEYCODE_MEDIA_PLAY
                || code == KeyEvent.KEYCODE_MEDIA_PAUSE
                || code == KeyEvent.KEYCODE_MEDIA_STOP) {
            if (key.getRepeatCount() > 0) return true;
            if (keyAction == KeyEvent.ACTION_UP) {
                // 部分蓝牙耳机 / 车机只发 ACTION_UP 或先 UP 后 DOWN：若刚处理过同键 DOWN 则吞掉，
                // 否则把它当一次独立按键处理，避免「耳机按键没反应」。
                synchronized (LOCK) {
                    if (sLastStdDownCode == code && now - sLastStdDownAt < 1500L) {
                        sLastStdDownCode = -1;
                        return true;
                    }
                }
            } else if (keyAction == KeyEvent.ACTION_DOWN) {
                synchronized (LOCK) {
                    sLastStdDownCode = code;
                    sLastStdDownAt = now;
                }
            } else {
                return true;
            }
            String a;
            if (code == KeyEvent.KEYCODE_MEDIA_NEXT) a = "nexttrack";
            else if (code == KeyEvent.KEYCODE_MEDIA_PREVIOUS) a = "previoustrack";
            else if (code == KeyEvent.KEYCODE_MEDIA_STOP) a = "stop";
            else if (code == KeyEvent.KEYCODE_MEDIA_PLAY) a = "play";
            else a = "pause";
            synchronized (LOCK) { cancelPendingLocked(); }
            sendAction(context, a);
            return true;
        }

        // 线控 / 播放暂停键：单击、双击、长按判定
        if (code != KeyEvent.KEYCODE_HEADSETHOOK && code != KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE) return false;
        final Context ctx = context.getApplicationContext();
        synchronized (LOCK) {
            if (keyAction == KeyEvent.ACTION_DOWN) {
                if (key.getRepeatCount() > 0) {
                    // 长按自动重复：撤销待执行的单击，交由 UP 时长判定
                    cancelPendingLocked();
                    return true;
                }
                sHookDownAt = now;
                if (sDownFallbackTask != null) H.removeCallbacks(sDownFallbackTask);
                // 个别蓝牙耳机只发 DOWN 不发 UP：1.2s 兜底按单击播放/暂停
                sDownFallbackTask = new Runnable() {
                    @Override public void run() {
                        synchronized (LOCK) {
                            if (sDownFallbackTask == this) sDownFallbackTask = null;
                            if (sHookDownAt == 0L) return;
                            sHookDownAt = 0L;
                            cancelPendingLocked();
                        }
                        sendAction(ctx, "playpause");
                    }
                };
                H.postDelayed(sDownFallbackTask, DOWN_FALLBACK_MS);
                return true;
            }
            if (keyAction != KeyEvent.ACTION_UP) return true;
            cancelPendingLocked();
            long held = (sHookDownAt > 0L) ? (now - sHookDownAt) : 0L;
            sHookDownAt = 0L;
            if (held >= LONG_PRESS_MS) {
                sHookUpAt = 0L;
                sendAction(ctx, "previoustrack");
                return true;
            }
            if (sHookUpAt > 0L && now - sHookUpAt <= DOUBLE_TAP_MS) {
                sHookUpAt = 0L;
                sendAction(ctx, "nexttrack");
                return true;
            }
            sHookUpAt = now;
            sSingleTapTask = new Runnable() {
                @Override public void run() {
                    synchronized (LOCK) {
                        if (sSingleTapTask == this) sSingleTapTask = null;
                    }
                    sendAction(ctx, "playpause");
                }
            };
            H.postDelayed(sSingleTapTask, DOUBLE_TAP_MS);
            return true;
        }
    }
}
