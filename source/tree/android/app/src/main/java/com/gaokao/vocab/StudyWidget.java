package com.gaokao.vocab;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.widget.RemoteViews;
import android.util.Log;

/**
 * v3.8.0 桌面小组件：显示今日背诵进度 / 连续天数 / 提醒入口。
 *
 * 数据来源：SharedPreferences "gaokao_study_widget"（由 JS 侧 window.NativeStudy.sync
 * 写入，通知提醒 StudyReminder 共用同一份数据）。小组件运行在独立进程上下文，
 * 读不到 WebView 的 localStorage，故必须由桥接同步一份到这里。
 *
 * 点击整块卡片打开 App；点击「提醒」按钮跳转到设置页（通过 extra 让前端打开设置）。
 */
public class StudyWidget extends AppWidgetProvider {

    @Override
    public void onUpdate(Context c, AppWidgetManager awm, int[] appWidgetIds) {
        for (int id : appWidgetIds) updateOne(c, awm, id);
    }

    @Override
    public void onReceive(Context c, Intent intent) {
        super.onReceive(c, intent);
        // JS 侧同步数据后发一个广播，触发所有小组件立即刷新
        if (intent != null && "com.gaokao.vocab.WIDGET_REFRESH".equals(intent.getAction())) {
            refresh(c);
        }
    }

    /** 刷新全部已添加的该组件实例 */
    public static void refresh(Context c) {
        try {
            AppWidgetManager awm = AppWidgetManager.getInstance(c);
            ComponentName cn = new ComponentName(c, StudyWidget.class);
            int[] ids = awm.getAppWidgetIds(cn);
            if (ids == null || ids.length == 0) return;
            for (int id : ids) updateOne(c, awm, id);
        } catch (Throwable e) {
            Log.w("StudyWidget", "refresh failed", e);
        }
    }

    private static void updateOne(Context c, AppWidgetManager awm, int id) {
        try {
            SharedPreferences p = c.getSharedPreferences(StudyReminder.PREFS, Context.MODE_PRIVATE);
            int today = p.getInt(StudyReminder.K_TODAY, 0);
            int goal = Math.max(1, p.getInt(StudyReminder.K_GOAL, 50));
            int streak = p.getInt(StudyReminder.K_STREAK, 0);
            boolean remindOn = p.getBoolean(StudyReminder.K_ENABLED, false);
            int[] tm = StudyReminder.getTime(c);
            String pct = Math.round(today * 100f / goal) + "%";

            RemoteViews v = new RemoteViews(c.getPackageName(), R.layout.widget_study);
            v.setTextViewText(R.id.widgetProgress, today + " / " + goal + " 词");
            v.setTextViewText(R.id.widgetPct, pct);
            v.setTextViewText(R.id.widgetStreak, streak > 0 ? "连续 " + streak + " 天" : "今天开始吧");
            v.setTextViewText(R.id.widgetRemind,
                    remindOn ? ("已设提醒 " + String.format("%02d:%02d", tm[0], tm[1])) : "点此开启每日提醒");

            // 进度条：API 24+ 用 setProgressBar，低版本仅文本（避免兼容问题）
            if (Build.VERSION.SDK_INT >= 24) {
                v.setProgressBar(R.id.widgetBar, goal, Math.min(today, goal), false);
            }

            Intent open = new Intent(c, MainActivity.class);
            open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            int flag = Build.VERSION.SDK_INT >= 31
                    ? PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                    : PendingIntent.FLAG_UPDATE_CURRENT;
            PendingIntent piOpen = PendingIntent.getActivity(c, 3001, open, flag);
            v.setOnClickPendingIntent(R.id.widgetRoot, piOpen);
            v.setOnClickPendingIntent(R.id.widgetRemind, piOpen);

            awm.updateAppWidget(id, v);
        } catch (Throwable e) {
            Log.w("StudyWidget", "updateOne failed", e);
        }
    }
}
