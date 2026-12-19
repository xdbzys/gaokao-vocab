package com.gaokao.vocab;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.util.Log;

import java.util.Calendar;

/**
 * v3.8.0 背单词提醒：每天定时发一条通知，提醒用户背单词。
 *
 * 数据源：与桌面小组件共用 SharedPreferences "gaokao_study_widget"，
 * JS 侧通过 window.NativeStudy 桥接把开关/时间/进度写入，这里读取后展示。
 *
 * 低版本兼容：minSdk 21
 * - 通知渠道：API 26+ 创建 channel，以下直接 notify
 * - 精确闹钟：API 23+ 用 setExactAndAllowWhileIdle，19~22 用 setExact，更低 set
 * - 开机自启：BootReceiver 收到 BOOT_COMPLETED 后按保存的时间重新注册
 */
public class StudyReminder {

    public static final String PREFS = "gaokao_study_widget";
    public static final String K_TODAY = "todayCount";
    public static final String K_GOAL = "dailyGoal";
    public static final String K_STREAK = "streak";
    public static final String K_ENABLED = "remindEnabled";
    public static final String K_HOUR = "remindHour";
    public static final String K_MIN = "remindMin";
    public static final String K_SYNC_DATE = "lastSyncDate";

    private static final String ACTION_REMIND = "com.gaokao.vocab.REMIND_STUDY";
    private static final String CHANNEL_ID = "study_reminder";
    private static final int REQ_REMIND = 2001;

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** JS 桥接：同步今日进度 / 目标 / 连续天数到原生（供通知与小组件读取） */
    public static void syncStudy(Context c, int today, int goal, int streak, String date) {
        try {
            prefs(c).edit()
                    .putInt(K_TODAY, today)
                    .putInt(K_GOAL, goal)
                    .putInt(K_STREAK, streak)
                    .putString(K_SYNC_DATE, date == null ? "" : date)
                    .apply();
            // 顺手刷新桌面小组件，保证进度即时可见
            StudyWidget.refresh(c);
        } catch (Throwable e) {
            Log.w("StudyReminder", "syncStudy failed", e);
        }
    }

    /** JS 桥接：设置提醒。enabled=false 时取消闹钟；否则按 hour/min 每天重复 */
    public static void setReminder(Context c, boolean enabled, int hour, int minute) {
        try {
            SharedPreferences.Editor ed = prefs(c).edit()
                    .putBoolean(K_ENABLED, enabled)
                    .putInt(K_HOUR, hour)
                    .putInt(K_MIN, minute);
            ed.apply();
            if (enabled) schedule(c, hour, minute);
            else cancel(c);
        } catch (Throwable e) {
            Log.w("StudyReminder", "setReminder failed", e);
        }
    }

    public static boolean isEnabled(Context c) {
        try { return prefs(c).getBoolean(K_ENABLED, false); } catch (Throwable e) { return false; }
    }

    public static int[] getTime(Context c) {
        try {
            return new int[]{prefs(c).getInt(K_HOUR, 20), prefs(c).getInt(K_MIN, 0)};
        } catch (Throwable e) { return new int[]{20, 0}; }
    }

    /** 注册每天重复的闹钟 */
    public static void schedule(Context c, int hour, int minute) {
        try {
            AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
            if (am == null) return;
            PendingIntent pi = pending(c);
            Calendar cal = Calendar.getInstance();
            cal.set(Calendar.HOUR_OF_DAY, hour);
            cal.set(Calendar.MINUTE, minute);
            cal.set(Calendar.SECOND, 0);
            cal.set(Calendar.MILLISECOND, 0);
            long trigger = cal.getTimeInMillis();
            // 若今天的时间点已过，顺延到明天，避免立即弹一条
            if (trigger <= System.currentTimeMillis()) trigger += 24L * 60 * 60 * 1000;
            if (Build.VERSION.SDK_INT >= 23) {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, trigger, pi);
            } else if (Build.VERSION.SDK_INT >= 19) {
                am.setExact(AlarmManager.RTC_WAKEUP, trigger, pi);
            } else {
                am.set(AlarmManager.RTC_WAKEUP, trigger, pi);
            }
        } catch (Throwable e) {
            Log.w("StudyReminder", "schedule failed", e);
        }
    }

    public static void cancel(Context c) {
        try {
            AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
            if (am != null) am.cancel(pending(c));
        } catch (Throwable e) {
            Log.w("StudyReminder", "cancel failed", e);
        }
    }

    private static PendingIntent pending(Context c) {
        Intent i = new Intent(c, ReminderReceiver.class);
        i.setAction(ACTION_REMIND);
        int flag = Build.VERSION.SDK_INT >= 31
                ? PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                : PendingIntent.FLAG_UPDATE_CURRENT;
        return PendingIntent.getBroadcast(c, REQ_REMIND, i, flag);
    }

    /** 设备重启后按保存的时间恢复闹钟 */
    public static class BootReceiver extends BroadcastReceiver {
        @Override
        public void onReceive(Context c, Intent intent) {
            try {
                if (isEnabled(c)) {
                    int[] t = getTime(c);
                    schedule(c, t[0], t[1]);
                }
                StudyWidget.refresh(c);
            } catch (Throwable ignored) {}
        }
    }

    /** 闹钟到点：发通知 + 重新排下一天 */
    public static class ReminderReceiver extends BroadcastReceiver {
        @Override
        public void onReceive(Context c, Intent intent) {
            try {
                showNotification(c);
                // 每天重复：重新排下一次
                if (isEnabled(c)) {
                    int[] t = getTime(c);
                    schedule(c, t[0], t[1]);
                }
            } catch (Throwable e) {
                Log.w("StudyReminder", "onReceive failed", e);
            }
        }
    }

    /** 供 JS 桥接调用的测试通知 */
    public static void showTest(Context c) {
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        createChannel(nm);
        Notification.Builder b = buildBase(c, "测试：该背单词啦", "这是一条测试通知，说明提醒已生效。");
        try { nm.notify(2004, b.build()); } catch (Throwable e) { Log.w("StudyReminder", "showTest failed", e); }
    }

    private static void showNotification(Context c) {
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        SharedPreferences p = prefs(c);
        int today = p.getInt(K_TODAY, 0);
        int goal = p.getInt(K_GOAL, 50);
        int streak = p.getInt(K_STREAK, 0);
        String title = "该背单词啦";
        String body = "今日已背 " + today + "/" + goal + " 词"
                + (streak > 0 ? "，已连续 " + streak + " 天" : "") + "，坚持一下！";
        createChannel(nm);
        Notification.Builder b = buildBase(c, title, body);
        try { nm.notify(2003, b.build()); } catch (Throwable e) { Log.w("StudyReminder", "notify failed", e); }
    }

    private static void createChannel(NotificationManager nm) {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID, "背单词提醒", NotificationManager.IMPORTANCE_DEFAULT);
            ch.setDescription("每天定时提醒背单词");
            nm.createNotificationChannel(ch);
        }
    }

    private static Notification.Builder buildBase(Context c, String title, String body) {
        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= 26) {
            b = new Notification.Builder(c, CHANNEL_ID);
        } else {
            b = new Notification.Builder(c);
        }
        Intent open = new Intent(c, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int oflag = Build.VERSION.SDK_INT >= 31
                ? PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                : PendingIntent.FLAG_UPDATE_CURRENT;
        PendingIntent pi = PendingIntent.getActivity(c, 2002, open, oflag);
        b.setSmallIcon(R.drawable.ic_stat_listen)
                .setContentTitle(title)
                .setContentText(body)
                .setContentIntent(pi)
                .setAutoCancel(true)
                .setOnlyAlertOnce(true);
        if (Build.VERSION.SDK_INT >= 16) b.setPriority(Notification.PRIORITY_DEFAULT);
        return b;
    }
}
