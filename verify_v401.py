#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""v4.0.1 防闪退专项静态门禁：逐项断言本轮全部改动落盘。"""
import io, os, re, sys

ROOT = os.path.dirname(os.path.abspath(__file__))
PASS = 0
FAIL = 0

def read(p):
    with io.open(os.path.join(ROOT, p), encoding='utf-8') as f:
        return f.read()

def check(name, cond, extra=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print("PASS  " + name)
    else:
        FAIL += 1
        print("FAIL  " + name + ("  << " + extra if extra else ""))

ma = read('android/app/src/main/java/com/gaokao/vocab/MainActivity.java')
ps = read('android/app/src/main/java/com/gaokao/vocab/PlayerService.java')
wc = read('android/app/src/main/java/com/gaokao/vocab/WordCast.java')
mj = read('src/main.jsx')
gradle = read('android/app/build.gradle')
test = read('android/app/src/test/java/com/gaokao/vocab/PlayPathSmokeTest.java')

# ---- MainActivity：全局崩溃兜底 ----
check("MA 全局崩溃处理器安装", "installGlobalCrashHandler()" in ma and "setDefaultUncaughtExceptionHandler" in ma)
check("MA 崩溃先于一切初始化", ma.index('installGlobalCrashHandler();') < ma.index('loadSaveDir();'))
check("MA 崩溃日志落盘 crash_log.txt", 'crashLogFile()' in ma and '"crash_log.txt"' in ma)
check("MA 崩溃 Toast 提示", '应用出错：' in ma)
check("MA 交回系统默认处理器", 'prev.uncaughtException(t, e)' in ma)
check("MA 桥接 readCrashLog", '@JavascriptInterface' in ma and 'public String readCrashLog()' in ma)
check("MA 桥接 clearCrashLog", 'public void clearCrashLog()' in ma)
check("MA readCrashLog 限 200KB", '200000L' in ma)

# ---- PlayerService：多级兜底 ----
check("PS onStartCommand 顶层兜底", 'onStartCommandInner' in ps and 'onStartCommand failed' in ps)
check("PS onCreate 顶层兜底", 'onCreateInner' in ps and 'onCreate failed' in ps)
check("PS startWordCast 队列失败上报", 'listen_error:queue_read_failed' in ps)
check("PS startWordCast 内核不可用上报", 'listen_error:cast_unavailable' in ps)
check("PS startWordCast 异常上报", 'Log.e(TAG, "startWordCast failed", e)' in ps and 'listen_error:' in ps)
check("PS ensureCast 失败上报", 'listen_error:cast_init:' in ps)
check("PS Media3 内核保留", 'WordCast' in ps and 'mCast.start(list, startIdx' in ps)

# ---- WordCast：v4.0.0 内核完好 ----
check("WC ExoPlayer 内核", 'ExoPlayer.Builder(ctx).build()' in wc)
check("WC Media3 会话", 'MediaSession.Builder(ctx, mPlayer)' in wc)
check("WC USAGE_MEDIA", 'C.USAGE_MEDIA' in wc)
check("WC 噪声切换处理", 'setHandleAudioBecomingNoisy(true)' in wc)
check("WC 循环模式", 'REPEAT_MODE_ALL' in wc)

# ---- 前端：错误可视化 + 看门狗回退 ----
check("JS listen_error 提示", "action.indexOf('listen_error:') === 0" in mj and '系统播放通道异常' in mj)
check("JS 原生 ack 心跳(mediaAction)", 'window.__listenNativeAckAt = Date.now()' in mj)
check("JS 原生 ack 心跳(progress)", mj.count('__listenNativeAckAt = Date.now()') >= 2)
check("JS 看门狗 6 秒", 'window.__listenNativeWatchdog = setTimeout' in mj and ', 6000)' in mj)
check("JS 无心跳判定 4500ms", '(window.__listenNativeAckAt || 0) < 4500' in mj)
check("JS 原生失败 bypass 60s", '__listenNativeBypassUntil = Date.now() + 60000' in mj)
check("JS 双分支 bypass 守卫", mj.count('!nativeBypassed && listenSystemPlayerOn()') >= 2)
check("JS 停止清理看门狗", '清掉原生接管看门狗' in mj and '__listenNativeBypassUntil = 0' in mj)
check("JS 启动崩溃日志提示", "readCrashLog()" in mj and 'bkq_crash_sig' in mj and '崩溃诊断' in mj)
check("JS 回退提示", '系统播放通道未响应，已切换到应用内播放' in mj)
check("JS 版本 4.0.1", "const APP_VERSION = '4.0.1';" in mj)
check("JS 版本码 396", 'const APP_VERSION_CODE = 396;' in mj)

# ---- 版本与发布文件 ----
import json
vj = json.load(io.open(os.path.join(ROOT, 'version.json'), encoding='utf-8'))
au = json.load(io.open(os.path.join(ROOT, 'app-update.json'), encoding='utf-8'))
cj = json.load(io.open(os.path.join(ROOT, 'changelog.json'), encoding='utf-8'))
check("version.json 4.0.1/396", vj['version'] == '4.0.1' and vj['versionCode'] == 396)
check("app-update.json 4.0.1/396", au['version'] == '4.0.1' and au['versionCode'] == 396)
check("changelog.json latest", cj['latest'] == 'v4.0.1' and cj['releases'][0]['version'] == 'v4.0.1')
check("changelog 含防闪退条目", any('防闪退' in i for i in cj['releases'][0]['items']))
check("build.gradle 4.0.1/396", 'versionCode 396' in gradle and 'versionName "4.0.1"' in gradle)

# ---- 测试覆盖 ----
check("测试：整库播放冒烟", 'playAlbumFile_doesNotCrash' in test)
check("测试：坏 JSON 不崩溃", 'badAlbumInput_doesNotCrash' in test)
check("测试：重建 intent 不崩溃", 'nullIntent_rebuild_doesNotCrash' in test)
check("测试：播控不崩溃", 'mediaControls_doNotCrash' in test)
check("Robolectric 依赖", "org.robolectric:robolectric:4.15.1" in gradle)
check("testOptions 配置", 'includeAndroidResources' in gradle)

print("")
print("TOTAL: %d PASS / %d FAIL" % (PASS, FAIL))
sys.exit(1 if FAIL else 0)
