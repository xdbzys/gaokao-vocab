package com.gaokao.vocab;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.MediaMetadata;
import android.media.MediaPlayer;
import android.media.MediaDescription;
import android.media.browse.MediaBrowser;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.MediaStore;
import android.service.media.MediaBrowserService;
import android.service.media.MediaBrowserService.BrowserRoot;
import android.service.media.MediaBrowserService.Result;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.util.Log;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * 听读模式「系统播放器」服务（v2.62.0）
 *
 * 解决的问题：
 *  1. 网页 Audio 只能在应用内播放，退出 / 锁屏 / 息屏即静音
 *  2. 没有系统级播放入口，通知栏 / 锁屏 / 耳机线控都控制不了
 *  3. v2.61.0 之前通知栏与锁屏看不到进度条，不能拖动，不像音乐播放器
 *
 * v2.62.0 升级：
 *  - 播放本地 MP3 文件（MainActivity 预下载缓存），时长与进度精确
 *    （网络流媒体在很多机型上 getDuration() 返回 0，锁屏就没有进度条）
 *  - MediaSession 上报真实 position / duration / 速度，锁屏、蓝牙耳机、
 *    车机、手表都能显示进度条并拖动
 *  - 支持 onSeekTo（拖动进度）、onPlay / onPause / onSkipToNext / Previous
 *  - metadata 带 title（单词）/ artist（释义）/ album（词库名）
 *
 * 兼容性：minSdk 21（安卓 5.0.2 翻译笔 / MP5）起可用。
 *  - MediaSession / MediaStyle / PlaybackState：API 21+
 *  - 变速 setPlaybackParams：API 23+，低版本忽略变速（仍正常播放）
 *  - 前台服务类型 mediaPlayback：API 29+ 才需要
 *  - 通知渠道：API 26+ 才需要
 */
public class PlayerService extends MediaBrowserService {

    public static final String ACTION_PLAY = "com.gaokao.vocab.player.PLAY";
    public static final String ACTION_PAUSE = "com.gaokao.vocab.player.PAUSE";
    public static final String ACTION_RESUME = "com.gaokao.vocab.player.RESUME";
    public static final String ACTION_STOP = "com.gaokao.vocab.player.STOP";
    public static final String ACTION_MEDIA = "com.gaokao.vocab.player.MEDIA";
    public static final String ACTION_RATE = "com.gaokao.vocab.player.RATE";
    public static final String ACTION_META = "com.gaokao.vocab.player.META";
    public static final String ACTION_SEEK = "com.gaokao.vocab.player.SEEK";
    // v2.63.0：TTS 伴侣模式（系统语音朗读期间保持媒体卡片可见可控）
    public static final String ACTION_TTS = "com.gaokao.vocab.player.TTS";
    public static final String EXTRA_TTS_PLAYING = "tts_playing";
    public static final String EXTRA_TTS_DURATION = "tts_duration";

    public static final String EXTRA_URL = "url";
    public static final String EXTRA_PATH = "path";
    public static final String EXTRA_ID = "id";
    public static final String EXTRA_RATE = "rate";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_ARTIST = "artist";
    public static final String EXTRA_ALBUM = "album";
    public static final String EXTRA_SEEK = "seek";
    public static final String EXTRA_MEDIA_ACTION = "media_action";
    // v2.64.0：整库连续播放（Album 模式）
    public static final String ACTION_ALBUM = "com.gaokao.vocab.player.ALBUM";
    public static final String ACTION_ALBUM_SEEK = "com.gaokao.vocab.player.ALBUM_SEEK";
    public static final String EXTRA_ALBUM_JSON = "album_json";
    public static final String EXTRA_ALBUM_INDEX = "album_index";
    public static final String EXTRA_ALBUM_PATH = "album_path";
    // v2.65.0：整库合成单一音频文件（File Album 模式）——
    // 英文 mp3 解码 + 中文 TTS 合成 + 词间静音 → 一个 WAV 文件 → 单 MediaPlayer 播放
    public static final String ACTION_ALBUM_FILE = "com.gaokao.vocab.player.ALBUM_FILE";
    // v3.9.1：原生作为播放状态事实源，JS 可更新队列元数据 / 主动拉取状态快照
    public static final String ACTION_QUEUE = "com.gaokao.vocab.player.QUEUE";
    public static final String ACTION_STATE = "com.gaokao.vocab.player.STATE";
    // v3.9.4：原生定时关闭（WebView 锁屏冻结时 JS setTimeout 不可靠，由前台服务持有）
    public static final String ACTION_SLEEP_TIMER = "com.gaokao.vocab.player.SLEEP_TIMER";
    public static final String EXTRA_SLEEP_MINUTES = "sleep_minutes";


    private static final String TAG = "GaokaoPlayer";
    // v2.74.0：渠道 ID 升级（gaokao_listen_playback → _v2）。
    // 旧渠道一旦被系统/用户改成「静音」或「隐藏」，其 importance 无法再被代码提升，
    // vivo / 小米等定制系统会把这种静音渠道的媒体通知整条折叠，控制中心就看不到播放卡片。
    private static final String CHANNEL_ID = "gaokao_listen_playback_v2";
    private static final String CHANNEL_ID_OLD = "gaokao_listen_playback";
    private static final int NOTIFY_ID = 20260101;

    /** JS 回调：播放结束 / 出错 / 媒体按键 / 进度 */
    public interface PlayerCallback {
        void onEvent(String id, String type);
    }

    private static volatile PlayerCallback sCallback;

    public static void setCallback(PlayerCallback cb) {
        sCallback = cb;
    }

    private static void emit(String id, String type) {
        if (sCallback == null) return;
        try {
            sCallback.onEvent(id == null ? "" : id, type);
        } catch (Throwable ignored) {
        }
    }

    /** 供 JS 侧 window.NativePlayer.getPosition() / getDuration() 同步读取 */
    private static volatile int sPosition = 0;
    private static volatile int sDuration = 0;

    public static int peekPosition() {
        return sPosition;
    }

    public static int peekDuration() {
        return sDuration;
    }

    /** 服务是否存活：MainActivity 据此决定控制指令是否下发（防 FGS 闪退） */
    public static volatile boolean sRunning = false;

    // v3.9.1：媒体控制去重（通知按钮 / MediaSession 回调 / 广播可能双路送入）
    private static long sLastMediaAt = 0L;
    private static String sLastMediaName = "";
    public static volatile PlayerService sInst = null;

    private MediaPlayer mPlayer;
    private MediaSession mSession;
    /** v4.0.0：曲目化听读内核（ExoPlayer + Media3 MediaSession） */
    private WordCast mCast = null;
    private boolean mCastInited = false;
    private String mWordCfgKey = "";
    private PowerManager.WakeLock mWakeLock;
    private AudioManager mAudioManager;
    private AudioManager.OnAudioFocusChangeListener mFocusListener;
    // v3.0.0：API26+ 用 AudioFocusRequest 明确登记媒体属性，系统据此把本 App
    // 识别为「媒体播放者」（vivo/OPPO 的音频焦点与媒体卡片归属判断依赖此属性）。
    private android.media.AudioFocusRequest mFocusReq = null;
    /** v2.98.0：短暂失焦暂停后，焦点恢复时是否自动续播 */
    private boolean mResumeOnFocusGain = false;
    private boolean mMediaButtonBound = false;
    private BroadcastReceiver mNoisyReceiver = null;
    private String mFileLoopOrder = "list";
    private Handler mHandler;

    private String mId = "";
    private String mTitle = "背群英 · 听读";
    private String mArtist = "背群英";
    private String mAlbum = "高考词汇听读";
    private float mRate = 1f;
    private boolean mPaused = false;
    private boolean mHasPlayed = false;
    private int mDuration = 0;
    /** v3.9.3：会话元数据缓存键。旧实现每 500ms 重建一次 Metadata（含 512px 封面位图）
     *  并反复 setMetadata，既浪费 CPU，也会让部分 ROM 的系统媒体卡片闪烁/重建。 */
    private String mSessionMetaKey = "";
    /** v3.9.4：媒体会话队列滑动窗口（60 项），避免数千词全量下发 */
    private int mQueueStart = -1;
    private int mQueueEnd = -1;
    private int mLastQueueCur = -1;
    private long mSleepEndAt = 0L;
    private Runnable mSleepTask = null;
    private long mLastNotifProgressAt = 0L;

    // ===== v2.64.0 Album 整库连续播放 =====
    public static class AlbumWord {
        public String word;
        public String meaning;
        public String enUrl;
        public String zhText;
        public String key;
        AlbumWord(String w, String m, String e, String z) {
            word = w; meaning = m; enUrl = e; zhText = (z != null && z.length() > 0) ? z : m;
            key = (w == null ? "" : w).toLowerCase().replaceAll("\\s+", "")
                    + "_" + Math.abs((m == null ? "" : m).hashCode());
        }
    }
    private boolean mAlbumMode = false;
    private ArrayList<AlbumWord> mAlbumWords = new ArrayList<AlbumWord>();
    private int mAlbumIndex = 0;
    private String mAlbumName = "高考词汇";
    private float mAlbumRate = 1f;
    private int mAlbumAvgMs = 4500;
    private int mAlbumTotal = 0;
    private int mAlbumBaseMs = 0;
    private int mAlbumPendingNext = -1;
    /** v2.74.0：朗读阶段令牌，用于丢弃重复回调（防止同一个词被连播两遍） */
    private int mStageToken = 0;
    private int mStageConsumed = -1;
    // v2.66.0：逐词模式也按 JS 下发的「朗读顺序 + 遍数」执行（en-zh / zh-en / en）
    private String[] mAlbumSeq = null;
    private int mAlbumSeqPos = 0;
    private int mAlbumRepCur = 0;
    private TextToSpeech mTts = null;
    private boolean mTtsReady = false;
    private File mAlbumCacheDir = null;
    /** v2.75.0 高清中文语音包解压目录（filesDir/zhvoice），6337 条 22.05kHz 神经语音 */
    private File mZhPackDir = null;

    // ===== v2.65.0 File Album：整库合成单一 WAV 文件 =====
    private boolean mFileMode = false;               // 整库单文件模式（mAlbumMode 同时为 true）
    private float mFileRate = 1f;                    // 语速（setPlaybackParams 应用到整库文件）
    private boolean mFileLoop = true;                // 播完是否循环整库
    private long[] mFileStarts = null;               // 每个词在文件中的起始毫秒
    private int mFileIndex = -1;                     // 当前词序号（按播放位置推算）
    private File mFileOut = null;                    // 当前整库 WAV 文件（播放结束后可重播）
    private volatile int mBuildGen = 0;              // 合成任务代号：新一轮开始使旧构建线程自行退出
    private volatile boolean mBuildCancel = false;   // 取消合成
    private Thread mBuildThread = null;
    private File mAlbumWavDir = null;
    private java.util.HashMap<String, java.util.concurrent.CountDownLatch> mSynthLatches =
            new java.util.HashMap<String, java.util.concurrent.CountDownLatch>();
    // v2.74.0：整库输出从 16kHz 提升到 24kHz。
    // 16k 会把神经语音 24k 的齿音、气声全部抹掉，听感明显发闷、更像机器朗读；
    // 24k 与 TTS 原始采样率一致，不再二次降采样，代价是文件体积增加约 50%。
    private static final int OUT_SR = 24000;         // 输出采样率：24kHz 单声道 16bit
    private static final int OUT_BYTES_PER_MS = OUT_SR * 2 / 1000; // 48 字节/毫秒

    // ===== v2.66.0：听读参数（由 JS 下发，参与整库音频的实际生成） =====
    private int mCfgEnRepeat = 2;        // 英文朗读遍数（与 JS loadListenCfg 默认值一致）
    private int mCfgZhRepeat = 1;        // 中文朗读遍数（0 = 不读）
    private String mCfgOrder = "en-zh";  // en-zh / zh-en / en
    private int mCfgInnerGapMs = 600;    // 同一遍之间的间隔
    private int mCfgWordGapMs = 2000;    // 词间间隔
    private String mCfgZhSource = "net"; // net = 网络真人配音（拟人）；system = 手机自带语音引擎
    private int mCfgZhVoice = 0;         // 网络配音音色：0 度小娇（女声·推荐）/ 3 度逍遥 / 4 度丫丫
    private java.util.concurrent.ExecutorService mPrefetchPool = null; // 英文/中文音频并发预取
    private volatile int mPrefetchedUpto = -1;  // 已预取到第几个词（避免重复提交任务）
    // v2.70.0 中文发音源统计：让用户能在界面上看到本次实际用的是神经语音还是回退音
    private volatile int mZhEdgeOk = 0;   // 成功用 Edge 神经语音合成的中文词数
    private volatile int mZhFallback = 0; // Edge 失败、回退 百度/有道 的中文词数
    /** v2.77.0 Edge 通道连续失败次数：达到 3 次后本次进程不再尝试（该接口已大面积 403） */
    private static volatile int sEdgeFails = 0;


    /** 进度上报（每 500ms 一次，供锁屏 / 蓝牙 / JS 进度条使用） */
    private final Runnable mProgressTask = new Runnable() {
        @Override
        public void run() {
            try {
                if (mCast != null && mCast.isActive()) {
                    // v4.0.0：曲目化内核 —— 进度 = 当前词内部的真实播放进度 / 当前词真实时长
                    int cpos = mCast.position();
                    int cdur = mCast.duration();
                    sPosition = cpos;
                    sDuration = cdur;
                    emit("", "progress:" + cpos + ":" + cdur);
                } else if (mFileMode) {
                    // 整库单文件：真实进度 + 按位置推算当前词，序号变化时回传 JS
                    int pos = 0;
                    try { if (mPlayer != null && mHasPlayed) pos = mPlayer.getCurrentPosition(); } catch (Throwable ignored) {}
                    if (mDuration <= 0) { try { if (mPlayer != null) mDuration = mPlayer.getDuration(); } catch (Throwable ignored) {} }
                    int dur = mDuration > 0 ? mDuration : 0;
                    sPosition = pos; sDuration = dur;
                    emit("", "progress:" + pos + ":" + dur);
                    syncFileWordIndex(pos);
                    if (!mPaused) updateSessionState(PlaybackState.STATE_PLAYING);
                } else if (mAlbumMode) {
                    // 整库连续播放：进度 = 当前词起始偏移 + 当前词内部进度（限幅到单词语估算时长）
                    if (!mPaused) {
                        int wordPos = 0;
                        try { if (mPlayer != null && mHasPlayed) wordPos = mPlayer.getCurrentPosition(); } catch (Throwable ignored) {}
                        int pos = mAlbumBaseMs + Math.min(wordPos, mAlbumAvgMs);
                        int dur = (mAlbumTotal > 0 ? mAlbumTotal : 1) * mAlbumAvgMs;
                        sPosition = pos; sDuration = dur;
                        emit("", "progress:" + pos + ":" + dur);
                        updateSessionState(PlaybackState.STATE_PLAYING);
                    }
                } else if (mPlayer != null && mHasPlayed && !mPaused) {
                    int pos = 0;
                    try {
                        pos = mPlayer.getCurrentPosition();
                    } catch (Throwable ignored) {
                    }
                    if (mDuration <= 0) {
                        try {
                            mDuration = mPlayer.getDuration();
                        } catch (Throwable ignored) {
                        }
                    }
                    if (mDuration > 0) {
                        sPosition = pos;
                        sDuration = mDuration;
                        emit("", "progress:" + pos + ":" + mDuration);
                        updateSessionState(PlaybackState.STATE_PLAYING);
                    }
                }
            } catch (Throwable ignored) {
            }
            // v3.9.4：每 3 秒刷新一次通知栏进度条；只在播放中刷新，避免暂停/待机空耗
            try {
                long now = System.currentTimeMillis();
                if (!mPaused && mInForeground && now - mLastNotifProgressAt >= 3000L) {
                    mLastNotifProgressAt = now;
                    refreshNotificationOnly();
                }
            } catch (Throwable ignored) {}
            if (mHandler != null) mHandler.postDelayed(this, 500);
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        sRunning = true;
        sInst = this;
        // v4.0.1：onCreate 顶层兜底 —— 服务创建阶段的任何异常都不允许杀死进程
        try {
            onCreateInner();
        } catch (Throwable e) {
            Log.e(TAG, "onCreate failed", e);
        }
    }

    private void onCreateInner() {
        mHandler = new Handler(Looper.getMainLooper());
        try {
            mAudioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        } catch (Throwable ignored) {
        }
        createChannel();
        mAlbumCacheDir = new File(getCacheDir(), "album_media");
        try { if (mAlbumCacheDir != null && !mAlbumCacheDir.exists()) mAlbumCacheDir.mkdirs(); } catch (Throwable ignored) {}
        // v2.78.0 听读改为在线流式播放，不再把每个词的音频存到本地。
        // 老版本升级上来时缓存目录里可能已经堆了几百 MB，这里做一次一次性清理（用一个标记位保证只跑一次）。
        purgeLegacyAlbumCacheOnce();
        mAlbumWavDir = new File(getCacheDir(), "album_wav");
        try { if (mAlbumWavDir != null && !mAlbumWavDir.exists()) mAlbumWavDir.mkdirs(); } catch (Throwable ignored) {}
        // v2.77.0 高清语音包改为「按需可选」：默认不下载，避免 15.7MB 常驻占用。
        // 只有用户在设置里主动开启离线语音时才在后台准备，且整段逻辑幂等。
        mZhPackDir = new File(getFilesDir(), "zhvoice");
        initTts();
        if (zhOfflineEnabled(this)) {
            try {
                new Thread(new Runnable() {
                    @Override public void run() { try { ensureZhPack(); } catch (Throwable ignored) {} }
                }, "zh-pack").start();
            } catch (Throwable ignored) {}
        }
        if (mHandler != null) mHandler.post(mProgressTask);
        // v2.99.0：服务创建即向系统媒体框架注册会话 token，
        // 使系统音乐控件 / 车机 / 蓝牙 / Wear OS 能发现并连接本应用（而非仅通知栏卡片）。
        ensureSession();
        // v3.9.1：动态注册耳机拔出广播（API 26+ 动态注册优先于静态，保证即时收到）
        try {
            mNoisyReceiver = new BroadcastReceiver() {
                @Override public void onReceive(Context c, Intent i) {
                    mediaAction("headset_unplugged");
                }
            };
            registerReceiver(mNoisyReceiver, new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY));
        } catch (Throwable ignored) { mNoisyReceiver = null; }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // v4.0.1：顶层兜底 —— 任何分发路径抛出的异常都不允许杀死进程（真机闪退根源之一）。
        // 捕获后上报 listen_error 给界面，由前端自动回退到应用内播放。
        try {
            return onStartCommandInner(intent, flags, startId);
        } catch (Throwable e) {
            Log.e(TAG, "onStartCommand failed", e);
            try {
                emit("", "listen_error:" + e.getClass().getSimpleName()
                        + (e.getMessage() == null ? "" : (":" + e.getMessage())));
            } catch (Throwable ignored) {
            }
            return START_STICKY;
        }
    }

    private int onStartCommandInner(Intent intent, int flags, int startId) {
        // v3.9.3：START_STICKY 被系统重建时会收到 null intent。旧代码此时仍
        // startForegroundCompat() 再返回 START_STICKY，会留下一条没有声音的幽灵通知，
        // 系统媒体卡片也一直挂着一个不可控的会话。没有播放任务就直接收尾。
        if (intent == null) {
            try { stopForeground(true); } catch (Throwable ignored) {}
            stopSelf();
            return START_NOT_STICKY;
        }
        String action = intent.getAction();
        // v3.9.3：起播前先用整库 JSON 里的词条信息填充标题/释义/词库名，
        // 让 startForeground 的第一帧通知就是正确的歌曲信息（而不是默认占位标题）。
        if (ACTION_ALBUM_FILE.equals(action) || ACTION_ALBUM.equals(action)) {
            peekAlbumMeta(intent.getStringExtra(EXTRA_ALBUM_PATH));
        }
        // v2.63.0：任何启动路径都必须先进入前台 —— API 26+ 用 startForegroundService
        // 启动后若不调 startForeground，系统直接抛 RemoteServiceException（无故闪退根源）。
        startForegroundCompat();
        if (ACTION_STOP.equals(action)) {
            clearSleepTimer();
            nativeStopAll();
            return START_NOT_STICKY;
        }
        // v3.9.4：原生定时关闭（0 = 取消），锁屏 / WebView 冻结时仍准时暂停
        if (ACTION_SLEEP_TIMER.equals(action)) {
            setSleepTimer(intent.getIntExtra(EXTRA_SLEEP_MINUTES, 0));
            return START_STICKY;
        }
        if (ACTION_PAUSE.equals(action)) {
            pauseInternal();
            return START_STICKY;
        }
        if (ACTION_RESUME.equals(action)) {
            resumeInternal();
            return START_STICKY;
        }
        if (ACTION_SEEK.equals(action)) {
            int pos = intent.getIntExtra(EXTRA_SEEK, 0);
            seekInternal(pos);
            syncFileWordIndex(pos);
            return START_STICKY;
        }
        if (ACTION_MEDIA.equals(action)) {
            String a = intent.getStringExtra(EXTRA_MEDIA_ACTION);
            if (a == null || a.length() == 0) a = "playpause";
            mediaAction(a);
            return START_STICKY;
        }
        // v3.9.1：JS 更新队列元数据（不重启播放），原生保存队列与索引作为事实源
        if (ACTION_QUEUE.equals(action)) {
            String aj = intent.getStringExtra(EXTRA_ALBUM_PATH);
            applyQueueMeta(aj);
            return START_STICKY;
        }
        // v3.9.1：JS 主动请求当前播放状态快照
        if (ACTION_STATE.equals(action)) {
            emitPlaybackState(mPaused ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING);
            return START_STICKY;
        }
        if (ACTION_RATE.equals(action)) {
            float rr = Math.max(0.5f, Math.min(2.5f, intent.getFloatExtra(EXTRA_RATE, 1f)));
            mRate = rr;
            // v2.66.0：语速实时生效——选中这里可以确保整库模式（单文件 / 逐词）也跟着变，
            // 且语速不参与整库音频合成，所以改语速不需要重新合成。
            if (mAlbumMode) mAlbumRate = rr;
            if (mFileMode) mFileRate = rr;
            applyRate();
            updateSessionState(mPaused ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING);
            return START_STICKY;
        }
        if (ACTION_META.equals(action)) {
            String t = intent.getStringExtra(EXTRA_TITLE);
            String ar = intent.getStringExtra(EXTRA_ARTIST);
            String al = intent.getStringExtra(EXTRA_ALBUM);
            if (t != null && t.length() > 0) mTitle = t;
            if (ar != null && ar.length() > 0) mArtist = ar;
            if (al != null && al.length() > 0) mAlbum = al;
            updateNotification();
            updateSessionState(mPaused ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING);
            return START_STICKY;
        }
        // v2.63.0：TTS 伴侣模式 —— 系统语音朗读（speechSynthesis）期间，
        // 媒体卡片保持「播放中」，锁屏 / 控制中心 / 耳机线控可暂停、继续、切词。
        // 声音仍由系统 TTS 引擎发出，原生只负责 MediaSession 状态与控制转发。
        if (ACTION_TTS.equals(action)) {
            boolean playing = intent.getBooleanExtra(EXTRA_TTS_PLAYING, false);
            int dur = intent.getIntExtra(EXTRA_TTS_DURATION, 0);
            if (playing) {
                mHasPlayed = true;
                mPaused = false;
                if (dur > 0) {
                    mDuration = dur;
                    sPosition = 0;
                    sDuration = dur;
                }
                // v3.0.1：系统 TTS 朗读期间同样保持会话活跃并持有媒体音频焦点，
                // 否则系统会把本会话判定为「无活跃音频」并回收，耳机按键随之失效。
                if (mSession != null) { try { mSession.setActive(true); } catch (Throwable ignored) {} }
                claimMediaButton();
                requestFocus();
                updateSessionState(PlaybackState.STATE_PLAYING);
            } else {
                mPaused = true;
                updateSessionState(PlaybackState.STATE_PAUSED);
            }
            updateNotification();
            return START_STICKY;
        }
        // v2.64.0：整库连续播放
        if (ACTION_ALBUM.equals(action)) {
            String aj = intent.getStringExtra(EXTRA_ALBUM_PATH);
            startAlbum(aj);
            return START_STICKY;
        }
        // v2.65.0：整库合成单一音频文件后播放（新优先路径）
        if (ACTION_ALBUM_FILE.equals(action)) {
            String aj = intent.getStringExtra(EXTRA_ALBUM_PATH);
            startAlbumFile(aj);
            return START_STICKY;
        }
        if (ACTION_ALBUM_SEEK.equals(action)) {
            int ai = intent.getIntExtra(EXTRA_ALBUM_INDEX, -1);
            if (mCast != null && mCast.isActive()) {
                mCast.jumpTo(ai);
                return START_STICKY;
            }
            if (mFileMode) {
                seekFileToWord(ai);
                return START_STICKY;
            }
            if (mAlbumMode && ai >= 0 && ai < mAlbumWords.size()) {
                stopAlbumWord();
                playAlbumWord(ai);
            }
            return START_STICKY;
        }
        if (ACTION_PLAY.equals(action)) {
            String url = intent.getStringExtra(EXTRA_URL);
            String path = intent.getStringExtra(EXTRA_PATH);
            mId = intent.getStringExtra(EXTRA_ID);
            if (mId == null) mId = "";
            mRate = intent.getFloatExtra(EXTRA_RATE, 1f);
            String title = intent.getStringExtra(EXTRA_TITLE);
            if (title != null && title.length() > 0) mTitle = title;
            String artist = intent.getStringExtra(EXTRA_ARTIST);
            if (artist != null && artist.length() > 0) mArtist = artist;
            String album = intent.getStringExtra(EXTRA_ALBUM);
            if (album != null && album.length() > 0) mAlbum = album;
            mPaused = false;
            mDuration = 0;
            startForegroundCompat();
            // 优先播放本地 MP3 文件：时长精确、进度可拖动、断网也能播
            if (path != null && path.length() > 0 && new File(path).exists()) {
                playSource(path, true);
            } else {
                playSource(url, false);
            }
        }
        return START_STICKY;
    }

    // v2.99.0：onBind 由 MediaBrowserService 父类实现，供系统媒体框架连接。
    // 旧版覆盖并返回 null，导致车机 / 系统媒体控件永远连不上本服务。

    @Override
    public BrowserRoot onGetRoot(String clientPackageName, int clientUid, Bundle rootHints) {
        // 允许系统媒体控件、车机、蓝牙耳机、Wear OS 等发现并连接本媒体源
        return new BrowserRoot("gaokao_listen_root", null);
    }

    @Override
    public void onLoadChildren(String parentId, Result<List<MediaBrowser.MediaItem>> result) {
        List<MediaBrowser.MediaItem> items = new ArrayList<MediaBrowser.MediaItem>();
        try {
            MediaDescription.Builder d = new MediaDescription.Builder();
            d.setMediaId("now_playing");
            d.setTitle(mTitle != null ? mTitle : "背群英 · 听读");
            d.setSubtitle(mArtist != null ? mArtist : "高考词汇");
            d.setDescription(mAlbum != null ? mAlbum : "听读中");
            // v3.0.0：Android 官方 Media Controls 要求 onLoadChildren 根项必须带
            // icon(bitmap/uri) + 非空 title/subtitle，SystemUI / vivo / OPPO 控制中心
            // 才会把这个媒体源收录进「正在播放」轮播卡片。缺 icon 时系统会忽略该源。
            try {
                android.graphics.Bitmap art = albumArt();
                if (art != null && !art.isRecycled()) d.setIconBitmap(art);
            } catch (Throwable ignored) {}
            // v3.9.2：把 sessionToken 挂到根项 extras，SystemUI / Android Auto / Wear OS
            // 据此把浏览器根项与可控制会话绑定，避免系统只看到「可浏览」却无法播控。
            try {
                android.os.Parcelable tok = null;
                if (mSession != null) {
                    tok = mSession.getSessionToken();
                } else if (mCast != null) {
                    // v4.0.0：会话已迁到 Media3，浏览器根项仍需挂上平台会话令牌，
                    // 否则车机 / Wear OS / SystemUI 只看到「可浏览」却无法播控。
                    Object pt = mCast.platformToken();
                    if (pt instanceof android.media.session.MediaSession.Token) {
                        tok = (android.media.session.MediaSession.Token) pt;
                    }
                }
                if (tok != null) {
                    Bundle extras = new Bundle();
                    extras.putParcelable("android.media.browse.extra.MEDIA_SESSION_TOKEN", tok);
                    d.setExtras(extras);
                }
            } catch (Throwable ignored) {}
            items.add(new MediaBrowser.MediaItem(d.build(), MediaBrowser.MediaItem.FLAG_PLAYABLE));
        } catch (Throwable ignored) {}
        result.sendResult(items);
    }

    @Override
    public void onDestroy() {
        clearSleepTimer();
        try { if (mCast != null) { mCast.release(); mCast = null; } } catch (Throwable ignored) {}
        sRunning = false;
        sInst = null;
        if (mNoisyReceiver != null) {
            try { unregisterReceiver(mNoisyReceiver); } catch (Throwable ignored) {}
            mNoisyReceiver = null;
        }
        mAlbumMode = false;
        mFileMode = false;
        mBuildCancel = true; // 中断整库合成线程
        try { if (mPrefetchPool != null) { mPrefetchPool.shutdownNow(); mPrefetchPool = null; } } catch (Throwable ignored) {}
        try { if (mTts != null) { mTts.stop(); mTts.shutdown(); mTts = null; } } catch (Throwable ignored) {}
        mTtsReady = false;
        if (mHandler != null) {
            try {
                mHandler.removeCallbacks(mProgressTask);
            } catch (Throwable ignored) {
            }
        }
        releasePlayer();
        abandonFocus();
        releaseWakeLock();
        if (mSession != null) {
            try {
                mSession.setActive(false);
                mSession.release();
            } catch (Throwable ignored) {
            }
            mSession = null;
        }
        try {
            stopForeground(true);
        } catch (Throwable ignored) {
        }
        mInForeground = false;
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(NOTIFY_ID);
        } catch (Throwable ignored) {
        }
        super.onDestroy();
    }

    // ================= 播放控制 =================

    /** source：本地文件路径（local=true）或网络 URL（local=false） */
    private void playSource(String source, boolean local) {
        if (source == null || source.length() == 0) {
            emit(mId, "error");
            return;
        }
        releasePlayer();
        requestFocus();
        acquireWakeLock();
        try {
            mPlayer = new MediaPlayer();
            if (Build.VERSION.SDK_INT >= 21) {
                mPlayer.setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                        .build());
            } else {
                mPlayer.setAudioStreamType(AudioManager.STREAM_MUSIC);
            }
            mPlayer.setWakeMode(this, PowerManager.PARTIAL_WAKE_LOCK);
            if (local) {
                mPlayer.setDataSource(source);
            } else {
                mPlayer.setDataSource(source);
            }
            mPlayer.setOnPreparedListener(new MediaPlayer.OnPreparedListener() {
                @Override
                public void onPrepared(MediaPlayer mp) {
                    mHasPlayed = true;
                    applyRate();
                    try {
                        mDuration = mp.getDuration();
                    } catch (Throwable ignored) {
                        mDuration = 0;
                    }
                    try {
                        // v3.0.0：真正起播时确保会话处于 active，系统控制中心据此认定
                        // 「本 App 正在播放媒体」（部分 ROM 会回收长期 inactive 的会话）。
                        if (mSession != null) { try { mSession.setActive(true); } catch (Throwable ignored) {} }
                        claimMediaButton();
                        mp.start();
                        mPaused = false;
                        updateSessionState(PlaybackState.STATE_PLAYING);
                        updateNotification();
                        // 通知 JS“真的开始播了”，用于区分「加载中」与「播放中」，避免暂停时被误判为播完
                        emit(mId, "start");
                    } catch (Throwable e) {
                        Log.e(TAG, "start failed", e);
                        emit(mId, "error");
                    }
                }
            });
            mPlayer.setOnCompletionListener(new MediaPlayer.OnCompletionListener() {
                @Override
                public void onCompletion(MediaPlayer mp) {
                    emit(mId, "end");
                    mPaused = true;
                    updateSessionState(PlaybackState.STATE_PAUSED);
                }
            });
            mPlayer.setOnErrorListener(new MediaPlayer.OnErrorListener() {
                @Override
                public boolean onError(MediaPlayer mp, int what, int extra) {
                    Log.e(TAG, "MediaPlayer error what=" + what + " extra=" + extra + " local=" + local);
                    // 本地文件损坏时直接上报错误，JS 会回退到应用内音频继续播放
                    emit(mId, "error");
                    return true;
                }
            });
            mPlayer.prepareAsync();
        } catch (Throwable e) {
            Log.e(TAG, "playSource failed", e);
            emit(mId, "error");
        }
    }

    private void pauseInternal() {
        if (mCast != null && mCast.isActive()) {
            mPaused = true;
            if (mTts != null) { try { mTts.stop(); } catch (Throwable ignored) {} }
            mCast.pause();
            updateNotification();
            return;
        }
        mPaused = true;
        // v2.72.0：暂停必须一声即停——停掉系统 TTS、暂停当前播放器，
        // 并撤销尚未触发的「词间间隔」任务，避免暂停后冒出下一个词的第一个音
        if (mTts != null) { try { mTts.stop(); } catch (Throwable ignored) {} }
        // 词间间隔待触发时暂停：撤掉定时任务并记下待播词，恢复时从这里继续
        try {
            if (mHandler != null && mGapPending && mAlbumGapTask != null) {
                mHandler.removeCallbacks(mAlbumGapTask);
                mGapPending = false;
                // v2.74.0：旧代码在这里把「当前词」记成待播词，恢复时 playAlbumWord(当前词)
                // 会把整个词从头再读一遍——这就是「暂停后又重复播放同一个单词」的来源。
                // 现在保留被撤掉的后续动作（下一遍 / 下一阶段），恢复时直接接着走。
            }
        } catch (Throwable ignored) {}
        try {
            if (mPlayer != null && mPlayer.isPlaying()) mPlayer.pause();
        } catch (Throwable ignored) {
        }
        updateSessionState(PlaybackState.STATE_PAUSED);
        updateNotification();
    }

    private void resumeInternal() {
        if (mCast != null && mCast.isActive()) {
            mPaused = false;
            claimMediaButton();
            requestFocus();
            mCast.resume();
            updateNotification();
            return;
        }
        mPaused = false;
        // v3.9.1：每次恢复播放重新认领媒体按钮与音频焦点，避免切应用 / 来电后按键失效
        claimMediaButton();
        requestFocus();
        if (mFileMode) {
            // 整库单文件：合成中（播放器未就绪）只需等构建线程播完自动起播
            if (mPlayer != null && mHasPlayed && !mPlayer.isPlaying()) {
                try { mPlayer.start(); updateSessionState(PlaybackState.STATE_PLAYING); } catch (Throwable ignored) {}
            } else if (mPlayer == null && mFileOut != null && mFileOut.exists()) {
                // 已播完一轮：媒体卡片上的播放键 → 从头重播
                playBuiltFile(mFileOut);
                return;
            }
            updateNotification();
            return;
        }
        if (mAlbumMode) {
            if (mAlbumGapResume != null) {
                Runnable r = mAlbumGapResume; mAlbumGapResume = null; mAlbumPendingNext = -1;
                r.run();
                return;
            }
            if (mAlbumPendingNext >= 0) {
                int n = mAlbumPendingNext; mAlbumPendingNext = -1; playAlbumWord(n); return;
            }
            if (mPlayer != null && mHasPlayed && !mPlayer.isPlaying()) {
                try { mPlayer.start(); updateSessionState(PlaybackState.STATE_PLAYING); } catch (Throwable ignored) {}
            } else {
                // 合成中 / 词间间隔 / 已释放：恢复时重播当前词（类似音乐重播当前曲）
                playAlbumWord(mAlbumIndex);
            }
            updateNotification();
            return;
        }
        if (!mHasPlayed) return;
        try {
            if (mPlayer != null && !mPlayer.isPlaying()) {
                mPlayer.start();
                updateSessionState(PlaybackState.STATE_PLAYING);
            }
        } catch (Throwable ignored) {
        }
        updateNotification();
    }

    private void seekInternal(int pos) {
        if (mCast != null && mCast.isActive()) {
            mCast.seekInWord(pos);
            return;
        }
        try {
            if (mPlayer != null && mHasPlayed) {
                if (Build.VERSION.SDK_INT >= 26) {
                    mPlayer.seekTo(pos, MediaPlayer.SEEK_PREVIOUS_SYNC);
                } else {
                    mPlayer.seekTo(pos);
                }
                updateSessionState(mPaused ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING);
            }
        } catch (Throwable ignored) {
        }
    }

    private void releasePlayer() {
        if (mPlayer != null) {
            try {
                if (mPlayer.isPlaying()) mPlayer.stop();
            } catch (Throwable ignored) {
            }
            try {
                mPlayer.release();
            } catch (Throwable ignored) {
            }
            mPlayer = null;
        }
        mHasPlayed = false;
        mDuration = 0;
    }

    private void applyRate() {
        if (mCast != null) { try { mCast.setSpeed(mRate); } catch (Throwable ignored) {} }
        if (mFileMode) mFileRate = Math.max(0.5f, Math.min(2.5f, mRate)); // v2.65.0：整库文件语速同步
        if (mPlayer == null) return;
        if (Build.VERSION.SDK_INT < 23) return; // 变速需 API 23+，低版本直接原速播放
        try {
            float r = Math.max(0.5f, Math.min(2.5f, mRate));
            android.media.PlaybackParams p = new android.media.PlaybackParams();
            p.setSpeed(r);
            mPlayer.setPlaybackParams(p);
        } catch (Throwable ignored) {
        }
    }

    // ================= 音频焦点 / 唤醒锁 =================

    /**
     * v3.0.0：起播时向系统登记「当前媒体按钮接收者」。
     * 官方 troubleshooting 指出：若 active 播放器未认领 media button receiver，
     * 耳机的播放/暂停键会错误地发给上一次播放的 App，且控制中心不把本 App
     * 当作当前媒体源。这里通过 MediaSession 的 FLAG_HANDLES_MEDIA_BUTTONS
     * + setActive(true) 让系统把媒体按键路由到本会话；独立 MEDIA_BUTTON
     * 广播接收器在 Manifest 中声明，供息屏/进程未起时唤醒。
     */
    private void claimMediaButton() {
        if (mSession == null) return;
        try {
            mSession.setActive(true);
        } catch (Throwable ignored) {}
        // v3.0.1：把 MEDIA_BUTTON 接收者正式绑定到本 MediaSession。
        // 只有 setActive + FLAG_HANDLES_MEDIA_BUTTONS 还不够——系统需要知道当会话
        // 失活/被回收时该把耳机按键发给谁来唤醒。绑定后，按键优先经本会话的
        // Callback(onPlay/onPause/onSkipToNext/onSkipToPrevious)，失活时经该组件唤醒。
        if (!mMediaButtonBound) {
            try {
                android.content.ComponentName cn =
                        new android.content.ComponentName(this, MediaButtonReceiver.class);
                if (android.os.Build.VERSION.SDK_INT >= 35) {
                    // API 35+ 推荐用 ComponentName 绑定 BroadcastReceiver
                    mSession.setMediaButtonBroadcastReceiver(cn);
                } else {
                    // 兼容 API 21~34：显式 PendingIntent 指向本应用的接收组件
                    android.content.Intent mb = new android.content.Intent(
                            android.content.Intent.ACTION_MEDIA_BUTTON);
                    mb.setComponent(cn);
                    int fl = android.app.PendingIntent.FLAG_UPDATE_CURRENT;
                    if (android.os.Build.VERSION.SDK_INT >= 23) fl |= android.app.PendingIntent.FLAG_IMMUTABLE;
                    android.app.PendingIntent pi =
                            android.app.PendingIntent.getBroadcast(this, 99, mb, fl);
                    mSession.setMediaButtonReceiver(pi);
                }
                mMediaButtonBound = true;
            } catch (Throwable ignored) {}
        }
    }

    private void requestFocus() {
        if (mAudioManager == null) return;
        try {
            if (mFocusListener == null) {
                mFocusListener = new AudioManager.OnAudioFocusChangeListener() {
                    @Override
                    public void onAudioFocusChange(int focusChange) {
                        if (focusChange == AudioManager.AUDIOFOCUS_LOSS) {
                            // 永久失去焦点（别的音乐 App 长时间播放）：暂停并通知 JS 同步按钮
                            pauseInternal();
                            emit("", "paused");
                        } else if (focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
                            // 短暂失去（来电 / 语音播报）：暂停，恢复焦点后自动续播
                            pauseInternal();
                            mResumeOnFocusGain = true;
                            emit("", "paused");
                        } else if (focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK) {
                            // 可 duck（导航 / 提示音）：不打断听读，只把 MediaPlayer 音量压低，过后再恢复
                            // （系统 TTS 段的音量由 SSML volume 控制，无法在运行时改动，保持原样）
                            // 这样耳机里听读不会"一会被切掉一会又从头来"，更符合音乐 App 行为
                            try { if (mPlayer != null) mPlayer.setVolume(0.15f, 0.15f); } catch (Throwable ignored) {}
                        } else if (focusChange == AudioManager.AUDIOFOCUS_GAIN) {
                            // 焦点回来：先恢复 MediaPlayer 音量，若之前是短暂失去导致的暂停则自动继续
                            try { if (mPlayer != null) mPlayer.setVolume(1f, 1f); } catch (Throwable ignored) {}
                            if (mResumeOnFocusGain) {
                                mResumeOnFocusGain = false;
                                resumeInternal();
                                emit("", "resumed");
                            }
                        }
                    }
                };
            }
            if (Build.VERSION.SDK_INT >= 26) {
                try {
                    android.media.AudioAttributes aa = new android.media.AudioAttributes.Builder()
                            .setUsage(android.media.AudioAttributes.USAGE_MEDIA)
                            .setContentType(android.media.AudioAttributes.CONTENT_TYPE_MUSIC)
                            .build();
                    mFocusReq = new android.media.AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                            .setAudioAttributes(aa)
                            .setOnAudioFocusChangeListener(mFocusListener)
                            .build();
                    mAudioManager.requestAudioFocus(mFocusReq);
                    return;
                } catch (Throwable e) {
                    // 低版本 / 部分 ROM 不支持 AudioFocusRequest → 回退旧重载
                }
            }
            mAudioManager.requestAudioFocus(mFocusListener, AudioManager.STREAM_MUSIC,
                    AudioManager.AUDIOFOCUS_GAIN);
        } catch (Throwable ignored) {
        }
    }

    private void abandonFocus() {
        mResumeOnFocusGain = false;
        if (mAudioManager == null || mFocusListener == null) return;
        try {
            if (Build.VERSION.SDK_INT >= 26 && mFocusReq != null) {
                mAudioManager.abandonAudioFocusRequest(mFocusReq);
            } else {
                mAudioManager.abandonAudioFocus(mFocusListener);
            }
        } catch (Throwable ignored) {
        }
    }

    private void acquireWakeLock() {
        try {
            if (mWakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm == null) return;
                mWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "GaokaoVocab:ListenPlayback");
                mWakeLock.setReferenceCounted(false);
            }
            if (!mWakeLock.isHeld()) mWakeLock.acquire();
        } catch (Throwable ignored) {
        }
    }

    private void releaseWakeLock() {
        try {
            if (mWakeLock != null && mWakeLock.isHeld()) mWakeLock.release();
        } catch (Throwable ignored) {
        }
        mWakeLock = null;
    }

    // ================= v3.9.1 统一媒体控制（原生为播放状态事实源） =================

    /**
     * 所有控制入口（通知按钮、锁屏、蓝牙 AVRCP、MediaSession.Callback、耳机拔出）
     * 统一收敛于此，保证 WebView 后台冻结时仍可在原生层完成播放/暂停/切句/停止。
     */
    /** v3.9.2：媒体按键直投入口，避免经 startForegroundService 二次跳转或被 ROM 拦截 */
    public void handleMediaAction(String a) {
        mediaAction(a);
    }

    private void mediaAction(String a) {
        if (a == null || a.length() == 0) a = "playpause";
        synchronized (PlayerService.class) {
            long now = System.currentTimeMillis();
            if (a.equals(sLastMediaName) && now - sLastMediaAt < 220L) return;
            sLastMediaName = a;
            sLastMediaAt = now;
        }
        if ("playpause".equals(a)) {
            if (mPaused) resumeInternal(); else pauseInternal();
            emit("", mPaused ? "paused" : "resumed");
            emitPlaybackState(mPaused ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING);
        } else if ("pause".equals(a) || "headset_unplugged".equals(a)) {
            pauseInternal();
            emit("", "paused");
            emitPlaybackState(PlaybackState.STATE_PAUSED);
        } else if ("play".equals(a) || "resume".equals(a)) {
            resumeInternal();
            emit("", "resumed");
            emitPlaybackState(mPaused ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING);
        } else if ("nexttrack".equals(a)) {
            nativeSkip(1);
        } else if ("previoustrack".equals(a)) {
            nativeSkip(-1);
        } else if ("stop".equals(a)) {
            nativeStopAll();
        } else {
            emit("", a);
        }
    }

    /** 原生切句：整库单文件按词起始毫秒 seek，逐词专辑直接播目标词，均不依赖 JS */
    private void nativeSkip(int delta) {
        if (mCast != null && mCast.isActive()) {
            mCast.skip(delta);
            return;
        }
        if (mFileMode) {
            int total = (mAlbumWords != null) ? mAlbumWords.size() : 0;
            if (total <= 0 || mFileStarts == null) { emit("", delta > 0 ? "nexttrack" : "previoustrack"); return; }
            int cur = mFileIndex >= 0 ? mFileIndex : Math.max(0, mAlbumIndex);
            int n = cur + delta;
            if (n < 0) n = "list".equals(mFileLoopOrder) ? total - 1 : 0;
            if (n >= total) n = "list".equals(mFileLoopOrder) ? 0 : total - 1;
            if (mPlayer == null || !mHasPlayed) {
                if (mFileOut != null && mFileOut.exists()) {
                    playBuiltFileAt(mFileOut, (int) mFileStarts[n]);
                    syncFileWordIndex((int) mFileStarts[n]);
                }
            } else {
                seekFileToWord(n);
            }
            emitPlaybackState(mPaused ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING);
            return;
        }
        if (mAlbumMode) {
            int total = mAlbumWords.size();
            if (total <= 0) return;
            int n = mAlbumIndex + delta;
            if (n < 0) n = 0;
            if (n >= total) {
                if (delta > 0) { finishAlbum(); return; }
                n = total - 1;
            }
            mPaused = false;
            stopAlbumWord();
            playAlbumWord(n);
            claimMediaButton();
            requestFocus();
            emitPlaybackState(PlaybackState.STATE_PLAYING);
            return;
        }
        emit("", delta > 0 ? "nexttrack" : "previoustrack");
    }

    /** v3.9.4：系统媒体队列点选 / 按 mediaId 跳到指定词 */
    private void jumpToQueueIndex(int idx) {
        if (mAlbumWords == null || idx < 0 || idx >= mAlbumWords.size()) return;
        if (mCast != null && mCast.isActive()) {
            mCast.jumpTo(idx);
            return;
        }
        if (mFileMode) {
            if (mFileStarts != null && idx < mFileStarts.length) {
                int ms = (int) mFileStarts[idx];
                if (mPlayer == null || !mHasPlayed) {
                    if (mFileOut != null && mFileOut.exists()) playBuiltFileAt(mFileOut, ms);
                } else {
                    seekFileToWord(idx);
                }
                syncFileWordIndex(ms);
            }
        } else if (mAlbumMode) {
            mPaused = false;
            stopAlbumWord();
            playAlbumWord(idx);
            claimMediaButton();
            requestFocus();
        }
        updateSessionState(mPaused ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING);
        emitPlaybackState(mPaused ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING);
    }

    /** 停止：释放播放器 / 焦点 / 唤醒锁 / 前台通知，并通知 JS 复位界面 */
    private void nativeStopAll() {
        clearSleepTimer();
        if (mCast != null) { try { mCast.stop(); } catch (Throwable ignored) {} }
        try { stopAlbumWord(); } catch (Throwable ignored) {}
        mAlbumMode = false;
        mFileMode = false;
        mPaused = true;
        mBuildCancel = true;
        mAlbumIndex = 0;
        mFileIndex = -1;
        releasePlayer();
        abandonFocus();
        releaseWakeLock();
        if (mSession != null) {
            try { mSession.setActive(false); } catch (Throwable ignored) {}
        }
        updateSessionState(PlaybackState.STATE_STOPPED);
        emitPlaybackState(PlaybackState.STATE_STOPPED);
        emit("", "stopped");
        try { stopForeground(true); } catch (Throwable ignored) {}
        mInForeground = false;
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(NOTIFY_ID);
        } catch (Throwable ignored) {}
        stopSelf();
    }

    /** v3.9.4：原生定时关闭。到点只暂停（不撤媒体卡片），并把事件回传 JS 复位定时状态 */
    private void setSleepTimer(int minutes) {
        clearSleepTimer();
        if (minutes <= 0) {
            emit("", "sleep_timer:0");
            return;
        }
        long ms = Math.min(180L, (long) minutes) * 60000L;
        mSleepEndAt = System.currentTimeMillis() + ms;
        final long endAt = mSleepEndAt;
        mSleepTask = new Runnable() {
            @Override public void run() {
                synchronized (PlayerService.class) {
                    if (mSleepTask != this) return;
                    mSleepTask = null;
                    mSleepEndAt = 0L;
                }
                if (sRunning && !mPaused) pauseInternal();
                emit("", "sleep_timer_fired");
                emit("", "sleep_timer:0");
            }
        };
        if (mHandler != null) mHandler.postDelayed(mSleepTask, ms);
        emit("", "sleep_timer:" + minutes);
    }

    private void clearSleepTimer() {
        synchronized (PlayerService.class) {
            if (mSleepTask != null && mHandler != null) mHandler.removeCallbacks(mSleepTask);
            mSleepTask = null;
            mSleepEndAt = 0L;
        }
    }

    /** 供 JS 回前台时按真实剩余时间对齐定时关闭（WebView 冻结期间 JS 定时器不可靠） */
    public static int peekSleepRemainingSec() {
        long end = sInst == null ? 0L : sInst.mSleepEndAt;
        if (end <= 0L) return 0;
        return (int) Math.max(0L, (end - System.currentTimeMillis() + 999L) / 1000L);
    }

    /** JS 侧队列变化时只更新元数据与当前索引，不重启正在播放的音频 */
    private void applyQueueMeta(String jsonPath) {
        String parsed = readAlbumJson(jsonPath);
        if (parsed == null) return;
        try {
            org.json.JSONObject root = new org.json.JSONObject(parsed);
            org.json.JSONArray words = root.optJSONArray("words");
            if (words != null) {
                ArrayList<AlbumWord> list = new ArrayList<AlbumWord>();
                for (int i = 0; i < words.length(); i++) {
                    org.json.JSONObject o = words.getJSONObject(i);
                    String w = o.optString("word", "");
                    String m = o.optString("meaning", "");
                    if (w.length() == 0) continue;
                    list.add(new AlbumWord(w, m, o.optString("enUrl", ""), o.optString("zhText", m)));
                }
                if (!list.isEmpty()) mAlbumWords = list;
            }
            int idx = root.optInt("index", -1);
            if (idx >= 0 && mAlbumWords != null && idx < mAlbumWords.size()) {
                mAlbumIndex = idx;
                mFileIndex = mFileMode ? idx : mFileIndex;
                AlbumWord aw = mAlbumWords.get(idx);
                mTitle = aw.word;
                mArtist = shortMeaning(aw.meaning);
                mAlbum = root.optString("album", mAlbum);
            }
            updateNotification();
            updateSessionState(mPaused ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING);
            emitPlaybackState(mPaused ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING);
        } catch (Throwable ignored) {}
    }

    /** 统一播放状态快照：供 JS 在切后台 / 锁屏恢复时对齐真实播放状态 */
    private static String stateName(int state) {
        if (state == PlaybackState.STATE_PLAYING) return "playing";
        if (state == PlaybackState.STATE_PAUSED) return "paused";
        if (state == PlaybackState.STATE_BUFFERING) return "buffering";
        return "stopped";
    }

    private void emitPlaybackState(int code) {
        try {
            org.json.JSONObject o = new org.json.JSONObject();
            o.put("state", stateName(code));
            o.put("code", code);
            o.put("paused", mPaused);
            o.put("index", mFileMode ? Math.max(0, mFileIndex) : mAlbumIndex);
            o.put("queueSize", (mAlbumWords != null) ? mAlbumWords.size() : 0);
            o.put("position", sPosition);
            o.put("duration", sDuration);
            o.put("title", mTitle == null ? "" : mTitle);
            o.put("artist", mArtist == null ? "" : mArtist);
            o.put("album", mAlbum == null ? "" : mAlbum);
            o.put("mode", mFileMode ? "file" : (mAlbumMode ? "album" : "single"));
            emit("", "playback_state:" + o.toString());
        } catch (Throwable ignored) {}
    }

    public static String peekPlaybackStateJson() {
        PlayerService p = sInst;
        if (p == null) return "{\"state\":\"stopped\",\"paused\":true,\"index\":0,\"queueSize\":0}";
        int code = p.mPaused ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING;
        if (!sRunning) code = PlaybackState.STATE_STOPPED;
        try {
            org.json.JSONObject o = new org.json.JSONObject();
            o.put("state", stateName(code));
            o.put("code", code);
            o.put("paused", p.mPaused);
            o.put("index", p.mFileMode ? Math.max(0, p.mFileIndex) : p.mAlbumIndex);
            o.put("queueSize", (p.mAlbumWords != null) ? p.mAlbumWords.size() : 0);
            o.put("position", sPosition);
            o.put("duration", sDuration);
            o.put("title", p.mTitle == null ? "" : p.mTitle);
            o.put("artist", p.mArtist == null ? "" : p.mArtist);
            o.put("album", p.mAlbum == null ? "" : p.mAlbum);
            o.put("mode", p.mFileMode ? "file" : (p.mAlbumMode ? "album" : "single"));
            return o.toString();
        } catch (Throwable ignored) {
            return "{\"state\":\"stopped\",\"paused\":true,\"index\":0,\"queueSize\":0}";
        }
    }

    // ================= 通知栏 / MediaSession =================

    private void createChannel() {
        if (Build.VERSION.SDK_INT < 26) return;
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            // IMPORTANCE_DEFAULT + 无声：媒体卡片必须「不是静默通知」才会被 vivo 控制中心收录，
            // 但又不能真的响铃打扰，所以用 DEFAULT 级别并把声音/震动全部关掉。
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "听读播放",
                    NotificationManager.IMPORTANCE_DEFAULT);
            ch.setDescription("听读模式后台播放控制（锁屏 / 控制中心 / 耳机线控）");
            ch.setSound(null, null);
            ch.enableVibration(false);
            ch.enableLights(false);
            ch.setShowBadge(false);
            ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            nm.createNotificationChannel(ch);
            // 旧渠道主动删除，避免系统里残留一个永远不亮的同名分组让用户误判
            try { nm.deleteNotificationChannel(CHANNEL_ID_OLD); } catch (Throwable ignored) {}
        } catch (Throwable ignored) {
        }
    }

    private void ensureSession() {
        ensureCast();
    }

    /** v4.0.0：初始化听读「曲目化」内核（ExoPlayer + Media3 MediaSession） */
    private void ensureCast() {
        if (mCastInited) return;
        mCastInited = true;
        try {
            android.app.PendingIntent sePi = null;
            try {
                android.content.Intent open = new android.content.Intent(this, MainActivity.class);
                open.addFlags(android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP);
                int f = android.app.PendingIntent.FLAG_UPDATE_CURRENT;
                if (Build.VERSION.SDK_INT >= 23) f |= android.app.PendingIntent.FLAG_IMMUTABLE;
                sePi = android.app.PendingIntent.getActivity(this, 9, open, f);
            } catch (Throwable ignored) {}
            mCast = new WordCast(this, new WordCast.Sink() {
                @Override public File buildWordWav(int idx) { return wordWavFor(idx); }
                @Override public boolean cancelled() { return mBuildCancel; }
                @Override public void onWordIndex(int idx, String word, String meaning) {
                    mAlbumIndex = idx;
                    mTitle = word;
                    mArtist = shortMeaning(meaning);
                    updateNotification();
                    emit("", "album_index:" + idx);
                }
                @Override public void onState(int state) {
                    if (state == 1) {
                        mPaused = false;
                        emit("", "resumed");
                        emitPlaybackState(PlaybackState.STATE_PLAYING);
                    } else if (state == 2) {
                        mPaused = true;
                        emit("", "paused");
                        emitPlaybackState(PlaybackState.STATE_PAUSED);
                    } else if (state == 3) {
                        mPaused = true;
                        emit("", "ended");
                    } else if (state == 0) {
                        // v4.0.0：系统控制中心 / 车机上点「停止」→ 与通知栏停止按钮一致地完整收尾
                        // （mCast.stop() 自身会先把 mActive 置 false，故此处不会自我递归）
                        if (mCast != null && mCast.isActive()) {
                            mPaused = true;
                            try {
                                mHandler.post(new Runnable() {
                                    @Override public void run() { nativeStopAll(); }
                                });
                            } catch (Throwable ignored) {
                            }
                        }
                    }
                }
                @Override public void onSpeed(float speed) {
                    // v4.0.0：系统控制中心 / 车机 / 耳机改倍速 → 真实倍速回传界面，避免芯片显示与听感脱节
                    try {
                        float sp = Math.max(0.5f, Math.min(2.5f, speed));
                        if (Math.abs(sp - mRate) < 0.005f) return;
                        mRate = sp;
                        mAlbumRate = sp;
                        if (mFileMode) mFileRate = sp;
                        emit("", "rate:" + String.format(java.util.Locale.US, "%.2f", sp));
                    } catch (Throwable ignored) {
                    }
                }
            }, sePi);
            Object tok = mCast.platformToken();
            if (tok instanceof android.media.session.MediaSession.Token) {
                try { setSessionToken((android.media.session.MediaSession.Token) tok); } catch (Throwable ignored) {}
            }
        } catch (Throwable e) {
            Log.w(TAG, "WordCast init failed", e);
            mCast = null;
            // v4.0.1：内核初始化失败必须让界面知道（老机型 Media3 兼容问题时前端自动回退 JS 逐词）
            try {
                emit("", "listen_error:cast_init:" + e.getClass().getSimpleName()
                        + (e.getMessage() == null ? "" : (":" + e.getMessage())));
            } catch (Throwable ignored) {
            }
        }
    }

    /**
     * 上报播放状态。带真实 position / duration 后，锁屏、蓝牙耳机、车机
     * 才会显示可拖动的进度条（与音乐播放器一致）。
     */
    private void updateSessionState(int state) {
        if (mSession == null) return;
        // v2.64.0：Album 模式用「整库估算进度」上报，锁屏 / 控制中心显示完整时间轴与可拖动进度条
        // （v2.65.0 File 模式除外：它走通用真实进度路径，因为单文件有真实时长）
        if (mAlbumMode && !mFileMode) {
            int dur = (mAlbumTotal > 0 ? mAlbumTotal : 1) * mAlbumAvgMs;
            int wordPos = 0;
            try { if (mPlayer != null && mHasPlayed) wordPos = mPlayer.getCurrentPosition(); } catch (Throwable ignored) {}
            int pos = mAlbumBaseMs + Math.min(wordPos, mAlbumAvgMs);
            updateAlbumState(state, pos, dur);
            return;
        }
        try {
            int pos = 0;
            if (mPlayer != null && mHasPlayed) {
                try {
                    pos = mPlayer.getCurrentPosition();
                } catch (Throwable ignored) {
                }
            }
            int dur = mDuration > 0 ? mDuration : 0;
            applySessionState(state, pos, dur);
            applySessionMetadata(dur);
            emitPlaybackState(state);
        } catch (Throwable ignored) {
        }
    }

    /** v3.9.3：只更新会话播放状态（每 500ms 一条），不重建 Metadata。 */
    private void applySessionState(int state, int pos, int dur) {
        if (mSession == null) return;
        try {
            PlaybackState.Builder b = new PlaybackState.Builder();
            long actions = PlaybackState.ACTION_PLAY
                    | PlaybackState.ACTION_PAUSE
                    | PlaybackState.ACTION_PLAY_PAUSE
                    | PlaybackState.ACTION_STOP
                    | PlaybackState.ACTION_SKIP_TO_NEXT
                    | PlaybackState.ACTION_SKIP_TO_PREVIOUS
                    | PlaybackState.ACTION_SET_PLAYBACK_SPEED;
            if (dur > 0) actions |= PlaybackState.ACTION_SEEK_TO;
            if (mAlbumWords != null && !mAlbumWords.isEmpty()) actions |= PlaybackState.ACTION_SKIP_TO_QUEUE_ITEM;
            b.setActions(actions);
            if (mQueueStart >= 0 && mAlbumWords != null && !mAlbumWords.isEmpty()) {
                int cur = mFileMode ? Math.max(0, mFileIndex) : Math.max(0, mAlbumIndex);
                if (cur >= mAlbumWords.size()) cur = mAlbumWords.size() - 1;
                if (cur >= mQueueStart && cur < mQueueEnd) b.setActiveQueueItemId(cur - mQueueStart);
            }
            // v3.9.4：PlaybackState 的播放速率始终上报真实倍速（暂停由 state 表达），
            // 旧实现暂停时传 0f，会让读取 playbackSpeed 的车机/表盘显示 0 倍速。
            float speed = mFileMode ? mFileRate : (mAlbumMode ? mAlbumRate : mRate);
            if (speed <= 0f) speed = 1f;
            // 4 参数 setState（带速率与时间戳）仅 API 29+ 才有，低版本用 3 参数重载
            if (Build.VERSION.SDK_INT >= 29) {
                b.setState(state, pos, speed, System.currentTimeMillis());
            } else {
                b.setState(state, pos, speed);
            }
            mSession.setPlaybackState(b.build());
        } catch (Throwable ignored) {
        }
    }

    /** v3.9.4：向系统控制中心 / Android Auto / Wear OS 暴露「当前词附近」的可选队列。
     *  词库常达数千词，全量下发 QueueItem 开销过大，故只维护 60 项滑动窗口，
     *  且仅当窗口需要移动时重建，平时只轻量更新 activeQueueItemId。 */
    private void syncSessionQueue() {
        if (mSession == null || mAlbumWords == null || mAlbumWords.isEmpty()) return;
        try {
            int total = mAlbumWords.size();
            int cur = mFileMode ? Math.max(0, mFileIndex) : Math.max(0, mAlbumIndex);
            if (cur >= total) cur = total - 1;
            if (cur == mLastQueueCur) return;
            mLastQueueCur = cur;
            if (mQueueStart >= 0 && cur >= mQueueStart + 10 && cur < mQueueEnd - 10) {
                return; // 当前词仍在窗口内；activeQueueItemId 由 PlaybackState 每 500ms 同步
            }
            int start = Math.max(0, cur - 15);
            int end = Math.min(total, start + 60);
            if (end - start < 60) start = Math.max(0, end - 60);
            ArrayList<MediaSession.QueueItem> q = new ArrayList<MediaSession.QueueItem>();
            for (int i = start; i < end; i++) {
                AlbumWord aw = mAlbumWords.get(i);
                MediaDescription.Builder d = new MediaDescription.Builder();
                d.setMediaId("word:" + i);
                d.setTitle(aw.word);
                d.setSubtitle(shortMeaning(aw.meaning));
                d.setDescription(mAlbum);
                q.add(new MediaSession.QueueItem(d.build(), i - start));
            }
            mSession.setQueueTitle(mAlbum);
            mSession.setQueue(q);
            mQueueStart = start;
            mQueueEnd = end;
        } catch (Throwable ignored) {}
    }

    /** v3.9.3：元数据只在 标题/释义/词库/时长 真正变化时重建并提交。 */
    private void applySessionMetadata(int dur) {
        if (mSession == null) return;
        try {
            syncSessionQueue();
            String key = (mTitle == null ? "" : mTitle) + "|" + (mArtist == null ? "" : mArtist)
                    + "|" + (mAlbum == null ? "" : mAlbum) + "|" + dur;
            if (key.equals(mSessionMetaKey)) return;
            MediaMetadata.Builder mb = new MediaMetadata.Builder();
            mb.putString(MediaMetadata.METADATA_KEY_TITLE, mTitle);
            mb.putString(MediaMetadata.METADATA_KEY_ARTIST, mArtist);
            mb.putString(MediaMetadata.METADATA_KEY_ALBUM, mAlbum);
            // v3.0.0：系统「正在播放」控制中心读取这些键来展示媒体卡片，
            // 尤其是 MEDIA_ID 与 DISPLAY_* —— 缺失时部分 ROM（vivo/OPPO）不收录会话。
            mb.putString(MediaMetadata.METADATA_KEY_MEDIA_ID, "gaokao_listen_now");
            mb.putString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE, mTitle);
            mb.putString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE, mArtist);
            mb.putString(MediaMetadata.METADATA_KEY_DISPLAY_DESCRIPTION, mAlbum);
            if (dur > 0) mb.putLong(MediaMetadata.METADATA_KEY_DURATION, dur);
            // v2.72.0 + v3.0.0：专辑封面 → 锁屏 / 控制中心 / 车机像音乐软件一样显示图标
            try {
                android.graphics.Bitmap art = albumArt();
                if (art != null && !art.isRecycled()) {
                    mb.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, art);
                    mb.putBitmap(MediaMetadata.METADATA_KEY_ART, art);
                    mb.putBitmap(MediaMetadata.METADATA_KEY_DISPLAY_ICON, art);
                }
            } catch (Throwable ignored) {}
            mSession.setMetadata(mb.build());
            mSessionMetaKey = key;
        } catch (Throwable ignored) {
        }
    }

    /** v2.72.0：媒体卡片副标题用的精简释义（取前 24 字，去掉换行/多余空格） */
    private String shortMeaning(String m) {
        if (m == null) return "";
        String s = m.replace('\n', ' ').replace('\r', ' ').trim();
        if (s.length() > 24) s = s.substring(0, 24) + "…";
        return s;
    }

    /** v2.72.0：媒体卡片封面（锁屏 / 控制中心 / 车机显示，像音乐软件一样有专辑图） */
    private android.graphics.Bitmap mArtBmp = null;
    private android.graphics.Bitmap albumArt() {
        if (mArtBmp != null && !mArtBmp.isRecycled()) return mArtBmp;
        try {
            int size = 512;
            android.graphics.Bitmap bmp = android.graphics.Bitmap.createBitmap(size, size,
                    android.graphics.Bitmap.Config.ARGB_8888);
            android.graphics.Canvas c = new android.graphics.Canvas(bmp);
            android.graphics.Paint bg = new android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG);
            bg.setShader(new android.graphics.LinearGradient(0, 0, size, size,
                    0xFF2563EB, 0xFF7C3AED, android.graphics.Shader.TileMode.CLAMP));
            c.drawRect(0, 0, size, size, bg);
            android.graphics.Paint ring = new android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG);
            ring.setStyle(android.graphics.Paint.Style.STROKE);
            ring.setStrokeWidth(size * 0.035f);
            ring.setColor(0x33FFFFFF);
            c.drawCircle(size / 2f, size / 2f, size * 0.34f, ring);
            android.graphics.Paint tp = new android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG);
            tp.setColor(0xFFFFFFFF);
            tp.setTextSize(size * 0.40f);
            tp.setTextAlign(android.graphics.Paint.Align.CENTER);
            tp.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
            android.graphics.Paint.FontMetrics fm = tp.getFontMetrics();
            float baseline = size / 2f - (fm.ascent + fm.descent) / 2f;
            c.drawText("背", size / 2f, baseline, tp);
            mArtBmp = bmp;
        } catch (Throwable e) {
            Log.w(TAG, "albumArt failed: " + e.getMessage());
        }
        return mArtBmp;
    }

    private int getSmallIcon() {
        // v2.74.0：通知小图标必须是「纯 alpha 图形」。旧代码直接用应用图标（adaptive icon），
        // vivo / OPPO 上会被渲染成灰块甚至整条通知不显示。这里优先取随包内置的矢量小图标，
        // 取不到再退回系统媒体图标，保证任何机型都能正常出通知。
        try {
            int id = getResources().getIdentifier("ic_stat_listen", "drawable", getPackageName());
            if (id != 0) return id;
        } catch (Throwable ignored) {
        }
        try {
            int ic = getApplicationInfo().icon;
            if (ic != 0 && Build.VERSION.SDK_INT < 21) return ic;
        } catch (Throwable ignored) {
        }
        return android.R.drawable.ic_media_play;
    }

    private PendingIntent mediaPendingIntent(String action, int reqCode) {
        Intent i = new Intent(this, PlayerService.class);
        i.setAction(ACTION_MEDIA);
        i.putExtra(EXTRA_MEDIA_ACTION, action);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        // v3.9.2：通知按钮统一以前台服务 PendingIntent 投递，国产 ROM 后台点击不被拦截
        if (Build.VERSION.SDK_INT >= 26) {
            return PendingIntent.getForegroundService(this, reqCode, i, flags);
        }
        return PendingIntent.getService(this, reqCode, i, flags);
    }

    private Notification buildNotification() {
        ensureSession();

        Intent contentIntent = new Intent(this, MainActivity.class);
        contentIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) piFlags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, 10, contentIntent, piFlags);

        Notification.Builder nb;
        if (Build.VERSION.SDK_INT >= 26) {
            nb = new Notification.Builder(this, CHANNEL_ID);
        } else {
            nb = new Notification.Builder(this);
        }
        nb.setContentTitle(mTitle)
                .setContentText(mPaused ? "已暂停 · " + mArtist : "正在播放 · " + mArtist)
                .setSubText(mAlbum)
                .setSmallIcon(getSmallIcon())
                .setContentIntent(pi)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setColor(0xFF2563EB);
        // v3.9.4：通知栏 / 锁屏显示真实播放进度条（与音乐 App 一致，可看进度）
        int progMax = sDuration > 0 ? sDuration : 0;
        nb.setProgress(progMax, Math.max(0, Math.min(progMax, sPosition)), false);
        // v2.74.0：媒体通知的标准属性。缺 category / visibility 时，vivo 控制中心的
        // 「媒体播控」卡片不会把这条通知认作播放器，只当成普通通知折叠掉。
        if (Build.VERSION.SDK_INT >= 21) {
            nb.setCategory(Notification.CATEGORY_TRANSPORT)
              .setVisibility(Notification.VISIBILITY_PUBLIC);
        }
        // 静音由通知渠道（setSound(null) + 关震动）保证；
        // Notification.Builder 没有 setSilent（那是 NotificationCompat 的扩展方法）。
        if (Build.VERSION.SDK_INT >= 31) {
            // 前台服务通知默认会延迟约 10 秒才弹出（系统省电策略），
            // 表现为「已经开始播了但通知栏/控制中心什么都没有」。IMMEDIATE = 1，立即显示。
            // 用反射调用：不依赖 compileSdk 是否包含 API 31 的常量，构建更稳。
            try {
                java.lang.reflect.Method m = Notification.Builder.class
                        .getMethod("setForegroundServiceBehavior", int.class);
                m.invoke(nb, Integer.valueOf(1));
            } catch (Throwable ignored) {}
        }
        // v2.72.0：通知栏大图封面（与音乐 App 一致的可视化）
        try {
            android.graphics.Bitmap art = albumArt();
            if (art != null && !art.isRecycled()) nb.setLargeIcon(art);
        } catch (Throwable ignored) {}

        // v3.9.1：恢复音乐软件式通知控制 —— 上一句 / 播放暂停 / 下一句 / 停止，
        // 与系统「正在播放」、锁屏、蓝牙 AVRCP 共用同一套原生 mediaAction 控制链路。
        try {
            nb.addAction(android.R.drawable.ic_media_previous, "上一句", mediaPendingIntent("previoustrack", 11));
            nb.addAction(mPaused ? android.R.drawable.ic_media_play : android.R.drawable.ic_media_pause,
                    mPaused ? "播放" : "暂停", mediaPendingIntent("playpause", 12));
            nb.addAction(android.R.drawable.ic_media_next, "下一句", mediaPendingIntent("nexttrack", 13));
            nb.addAction(android.R.drawable.ic_menu_close_clear_cancel, "停止", mediaPendingIntent("stop", 14));
            Notification.MediaStyle style = new Notification.MediaStyle();
            Object castTok = (mCast != null) ? mCast.platformToken() : null;
            if (castTok instanceof android.media.session.MediaSession.Token) {
                style.setMediaSession((android.media.session.MediaSession.Token) castTok);
            } else if (mSession != null) {
                style.setMediaSession(mSession.getSessionToken());
            }
            // v3.9.3：紧凑视图最多 3 个按钮（上一句 / 播放暂停 / 下一句），
            // 旧代码传了 4 个索引，部分 ROM 的 SystemUI 直接放弃 MediaStyle 模板，
            // 导致控制中心把通知当普通通知折叠。停止按钮保留在展开视图。
            style.setShowActionsInCompactView(0, 1, 2);
            nb.setStyle(style);
        } catch (Throwable e) {
            Log.w(TAG, "media style unavailable", e);
        }
        return nb.build();
    }

    /** v3.9.4：仅刷新通知（进度条），不重复向 JS 发送媒体诊断 */
    private void refreshNotificationOnly() {
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            nm.notify(NOTIFY_ID, buildNotification());
        } catch (Throwable ignored) {
        }
    }

    private void updateNotification() {
        refreshNotificationOnly();
        reportMediaDiag();
    }

    /** v3.9.3：起播前读取整库 JSON 的标题信息，保证第一帧通知/媒体卡片信息完整 */
    private void peekAlbumMeta(String path) {
        try {
            String parsed = readAlbumJson(path);
            if (parsed == null) return;
            org.json.JSONObject root = new org.json.JSONObject(parsed);
            String name = root.optString("album", "");
            if (name.length() > 0) { mAlbumName = name; mAlbum = name; }
            org.json.JSONArray words = root.optJSONArray("words");
            if (words != null && words.length() > 0) {
                int idx = root.optInt("index", 0);
                if (idx < 0 || idx >= words.length()) idx = 0;
                org.json.JSONObject o = words.optJSONObject(idx);
                if (o != null) {
                    String w = o.optString("word", "");
                    String m = o.optString("meaning", "");
                    if (w.length() > 0) { mTitle = w; mArtist = shortMeaning(m); }
                }
            }
        } catch (Throwable ignored) {}
    }

    /** v3.9.1：把「通知/媒体卡片被系统挡住」的真实原因回传界面，而不是让用户干等 */
    private void reportMediaDiag() {
        String reason = "";
        boolean notifOk = true;
        boolean channelOk = true;
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                notifOk = nm.areNotificationsEnabled();
                if (Build.VERSION.SDK_INT >= 33) {
                    try {
                        if (checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
                                != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                            notifOk = false;
                            reason = "未授予通知权限";
                        }
                    } catch (Throwable ignored) {}
                }
                if (reason.length() == 0 && !notifOk) {
                    reason = "系统把本应用的通知关掉了";
                } else if (Build.VERSION.SDK_INT >= 26) {
                    NotificationChannel ch = nm.getNotificationChannel(CHANNEL_ID);
                    if (ch != null && ch.getImportance() == NotificationManager.IMPORTANCE_NONE) {
                        channelOk = false;
                        if (reason.length() == 0) reason = "「听读播放」通知渠道被关闭";
                    }
                }
            }
        } catch (Throwable ignored) {}
        try {
            org.json.JSONObject o = new org.json.JSONObject();
            o.put("ok", reason.length() == 0);
            o.put("reason", reason);
            o.put("notif", notifOk);
            o.put("channel", channelOk);
            o.put("sdk", Build.VERSION.SDK_INT);
            o.put("running", sRunning);
            emit("", "media_diag:" + o.toString());
        } catch (Throwable ignored) {}
        if (reason.length() > 0) emit("", "media_blocked:" + reason);
    }

    /** v3.9.3：供 MainActivity 桥接查询的通知/媒体诊断（无服务时也能返回当前权限状态） */
    public static String mediaDiagJson(Context ctx) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            boolean notif = nm != null && nm.areNotificationsEnabled();
            boolean perm = true;
            if (Build.VERSION.SDK_INT >= 33) {
                try {
                    perm = ctx.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
                            == android.content.pm.PackageManager.PERMISSION_GRANTED;
                } catch (Throwable ignored) {}
            }
            boolean channel = true;
            if (Build.VERSION.SDK_INT >= 26 && nm != null) {
                try {
                    NotificationChannel ch = nm.getNotificationChannel(CHANNEL_ID);
                    channel = ch == null || ch.getImportance() != NotificationManager.IMPORTANCE_NONE;
                } catch (Throwable ignored) {}
            }
            boolean ok = notif && perm && channel;
            org.json.JSONObject o = new org.json.JSONObject();
            o.put("ok", ok);
            o.put("notif", notif);
            o.put("perm", perm);
            o.put("channel", channel);
            o.put("sdk", Build.VERSION.SDK_INT);
            o.put("running", sRunning);
            return o.toString();
        } catch (Throwable e) {
            return "{\"ok\":false,\"notif\":false,\"perm\":false,\"channel\":false}";
        }
    }

    private boolean mInForeground = false;

    private void startForegroundCompat() {
        if (mInForeground) return;
        try {
            Notification n = buildNotification();
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIFY_ID, n,
                        android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(NOTIFY_ID, n);
            }
            mInForeground = true;
        } catch (Throwable e) {
            Log.e(TAG, "startForeground failed", e);
        }
    }

    // ================= v2.64.0 Album 整库连续播放 =================
    private String mZhPendingUtt = "";   // 中文合成超时去重标记

    private void setAudioAttrs(MediaPlayer mp) {
        if (Build.VERSION.SDK_INT >= 21) {
            mp.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .build());
        } else {
            mp.setAudioStreamType(AudioManager.STREAM_MUSIC);
        }
    }

    private int safeGetPos() {
        try { if (mPlayer != null && mHasPlayed) return mPlayer.getCurrentPosition(); } catch (Throwable ignored) {}
        return 0;
    }

    private String uriEncode(String v) {
        try { return URLEncoder.encode(v == null ? "" : v, "UTF-8").replace("+", "%20"); }
        catch (Throwable e) { return v == null ? "" : v; }
    }

    /** v2.74.0：挑选系统里音质最好的中文语音引擎（讯飞 / vivo / 华为优先，其次系统默认） */
    private String pickBestTtsEngine() {
        try {
            Intent probe = new Intent("android.intent.action.TTS_SERVICE");
            java.util.List<android.content.pm.ResolveInfo> list =
                    getPackageManager().queryIntentServices(probe, 0);
            if (list == null || list.isEmpty()) return null;
            String[] prefer = {
                    "com.iflytek.speechcloud",   // 讯飞语音引擎（多数 vivo / 华为机型预装）
                    "com.iflytek.tts",
                    "com.vivo.vivoicetts",       // vivo 自带
                    "com.huawei.tts",
                    "com.google.android.tts"
            };
            for (String p : prefer) {
                for (android.content.pm.ResolveInfo ri : list) {
                    if (ri.serviceInfo != null && p.equals(ri.serviceInfo.packageName)) return p;
                }
            }
            // 没有命中的首选引擎：用系统里第一个可用的中文引擎（跳过空的默认）
            for (android.content.pm.ResolveInfo ri : list) {
                if (ri.serviceInfo != null && ri.serviceInfo.packageName != null) {
                    return ri.serviceInfo.packageName;
                }
            }
        } catch (Throwable ignored) {}
        return null;
    }

    private void initTts() {
        try {
            final String enginePkg = pickBestTtsEngine();
            TextToSpeech.OnInitListener init = new TextToSpeech.OnInitListener() {
                @Override
                public void onInit(int status) {
                    if (status == TextToSpeech.SUCCESS && mTts != null) {
                        int r = mTts.setLanguage(Locale.SIMPLIFIED_CHINESE);
                        mTtsReady = (r != TextToSpeech.LANG_MISSING_DATA && r != TextToSpeech.LANG_NOT_SUPPORTED);
                        if (mTtsReady) {
                            // v2.74.0：语速贴近自然说话（0.94），音调不下压，
                            // 并把实际使用的引擎回传界面，方便判断「人机感」来自哪个声库
                            try { mTts.setSpeechRate(0.94f); } catch (Throwable ignored) {}
                            try { mTts.setPitch(1.0f); } catch (Throwable ignored) {}
                            try { emit("", "tts_engine:" + (enginePkg == null ? "系统默认" : enginePkg)); } catch (Throwable ignored) {}
                            try {
                                if (android.os.Build.VERSION.SDK_INT >= 21) {
                                    java.util.Set<android.speech.tts.Voice> vs = mTts.getVoices();
                                    if (vs != null) {
                                        android.speech.tts.Voice best = null;
                                        int bestScore = -1;
                                        for (android.speech.tts.Voice v : vs) {
                                            String nm = v.getName() == null ? "" : v.getName().toLowerCase();
                                            Locale vl = v.getLocale();
                                            if (vl == null || !"zh".equals(vl.getLanguage())) continue;
                                            int score = 0;
                                            if (nm.contains("xiaoxiao") || nm.contains("female") || nm.contains("xiaoyan")
                                                    || nm.contains("xiaoya")) score += 4;
                                            if (nm.contains("huawei") || nm.contains("google") || nm.contains("ifly")
                                                    || nm.contains("xiao") || nm.contains("yun")) score += 2;
                                            int q = 0;
                                            try {
                                                q = v.getQuality();
                                            } catch (Throwable ignored2) {}
                                            score += q;
                                            if (score > bestScore) { bestScore = score; best = v; }
                                        }
                                        if (best != null) mTts.setVoice(best);
                                    }
                                }
                            } catch (Throwable ignored) {}
                        }
                        try {
                            mTts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                                @Override public void onStart(String id) {}
                                @Override public void onDone(String id) {
                                    // v2.65.0：合成到文件的同步等待闩先放行
                                    releaseSynthLatch(id);
                                    onZhSynthesized(id);
                                }
                                @Override public void onError(String id) {
                                    releaseSynthLatch(id);
                                    onZhSynthesized(id);
                                }
                            });
                        } catch (Throwable ignored) {}
                    }
                }
            };
            if (enginePkg != null) {
                try { mTts = new TextToSpeech(this, init, enginePkg); }
                catch (Throwable e) { mTts = new TextToSpeech(this, init); }
            } else {
                mTts = new TextToSpeech(this, init);
            }
        } catch (Throwable ignored) {}
    }

    private void startAlbum(String json) {
        startWordCast(json);
    }

    private void playAlbumWord(final int idx) {
        if (!mAlbumMode) return;
        if (idx < 0 || idx >= mAlbumWords.size()) { finishAlbum(); return; }
        mAlbumIndex = idx;
        emit("", "album_index:" + idx);   // 通知 JS 当前词序号（高亮 / 序号显示）
        mAlbumBaseMs = idx * mAlbumAvgMs;
        mAlbumPendingNext = -1;
        mAlbumGapResume = null;
        AlbumWord w = mAlbumWords.get(idx);
        // v2.72.0：媒体卡片按音乐软件展示——标题=当前单词，副标题=中文释义，专辑=词库名
        mTitle = w.word != null ? w.word : mAlbumName;
        mArtist = shortMeaning(w.meaning);
        mAlbum = mAlbumName;
        updateNotification();
        updateSessionState(mPaused ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING);
        // v2.66.0：按「朗读顺序 + 遍数」生成阶段序列并开始第一阶段
        if ("en".equals(mCfgOrder)) mAlbumSeq = new String[]{"en"};
        else if ("zh-en".equals(mCfgOrder)) mAlbumSeq = new String[]{"zh", "en"};
        else mAlbumSeq = new String[]{"en", "zh"};
        mAlbumSeqPos = 0;
        mAlbumRepCur = 0;
        runAlbumStage(idx);
    }

    /** 播放当前阶段（en / zh）的一遍 */
    private void runAlbumStage(final int idx) {
        if (!mAlbumMode || idx != mAlbumIndex || mAlbumSeq == null) return;
        if (mAlbumSeqPos >= mAlbumSeq.length) { afterAlbumWord(idx); return; }
        // v2.74.0：每进入一个朗读阶段发一个令牌。MediaPlayer 在个别机型上会
        // 同时回调 onPrepared 失败与 onError（或 onCompletion 与 onError），
        // 旧代码把两次回调都当成「这一遍播完了」，于是遍数 +2、同一个词被连播两遍。
        final int tok = ++mStageToken;
        String st = mAlbumSeq[mAlbumSeqPos];
        if ("zh".equals(st)) {
            if (mCfgZhRepeat <= 0) { // 「中文不读」：跳过该阶段
                mAlbumSeqPos++;
                mAlbumRepCur = 0;
                runAlbumStage(idx);
                return;
            }
            playAlbumZh(idx, tok);
        } else playAlbumEn(idx, tok);
    }

    /** 一遍播完：未满遍数则再读一遍（含遍间隔），否则进入下一阶段 */
    private void onStageItemDone(final int idx, final int tok) {
        if (!mAlbumMode || mAlbumIndex != idx || mAlbumSeq == null) return;
        if (tok != mStageToken) return;              // 已被新的阶段取代（跳词/暂停）
        if (mStageConsumed == tok) return;           // 同一次回调重复到达 → 丢弃
        mStageConsumed = tok;
        mAlbumRepCur++;
        int reps = mAlbumRepCur;
        String st = mAlbumSeqPos < mAlbumSeq.length ? mAlbumSeq[mAlbumSeqPos] : "en";
        int need = "zh".equals(st) ? Math.max(0, mCfgZhRepeat) : Math.max(1, mCfgEnRepeat);
        if (reps < need) {
            gapThen(idx, mCfgInnerGapMs, new Runnable() {
                @Override public void run() { runAlbumStage(idx); }
            });
            return;
        }
        mAlbumSeqPos++;
        mAlbumRepCur = 0;
        if (mAlbumSeqPos >= mAlbumSeq.length) { afterAlbumWord(idx); return; }
        gapThen(idx, mCfgInnerGapMs, new Runnable() {
            @Override public void run() { runAlbumStage(idx); }
        });
    }

    /** 间隔 ms 后执行（暂停时不推进，恢复后继续） */
    private Runnable mAlbumGapTask = null;
    /** 暂停时被撤掉、但恢复后应当继续执行的动作（下一遍 / 下一阶段），避免重播整个词 */
    private Runnable mAlbumGapResume = null;
    private boolean mGapPending = false;
    private void gapThen(final int idx, int ms, final Runnable r) {
        mAlbumGapResume = r;
        final Runnable task = new Runnable() {
            @Override public void run() {
                mGapPending = false;
                if (!mAlbumMode || mAlbumIndex != idx) return;
                if (mPaused) return;     // 暂停期间不动，等 resumeInternal 执行 mAlbumGapResume
                mAlbumGapResume = null;
                r.run();
            }
        };
        mAlbumGapTask = task;
        mGapPending = true;
        if (ms <= 0) {
            if (mHandler != null) mHandler.post(task); else task.run();
        } else {
            mHandler.postDelayed(task, ms);
        }
    }

    private void playAlbumEn(final int idx, final int tok) {
        if (!mAlbumMode || idx != mAlbumIndex || idx < 0 || idx >= mAlbumWords.size()) return;
        final AlbumWord w = mAlbumWords.get(idx);
        final File target = new File(mAlbumCacheDir, "en_" + w.key + ".mp3");
        Runnable play = new Runnable() {
            @Override public void run() {
                if (!mAlbumMode || mAlbumIndex != idx || tok != mStageToken) return;
                if (target.exists() && target.length() > 200) {
                    playAlbumFile(target, new Runnable() {
                        @Override public void run() { onStageItemDone(idx, tok); }
                    });
                } else if (w.enUrl != null && w.enUrl.length() > 0) {
                    playAlbumUrl(w.enUrl, new Runnable() {
                        @Override public void run() { onStageItemDone(idx, tok); }
                    });
                } else {
                    onStageItemDone(idx, tok);
                }
            }
        };
        if (target.exists() && target.length() > 200) {
            play.run();
        } else if (streamMode() && w.enUrl != null && w.enUrl.length() > 0) {
            // 联网：直接播 URL，不写盘
            playAlbumUrl(w.enUrl, new Runnable() {
                @Override public void run() { onStageItemDone(idx, tok); }
            });
        } else {
            downloadToFile(w.enUrl, target, play);
        }
    }

    /**
     * v2.66.0 拟人语音：优先真人配音，失败逐级回退，保证「一定有声音」。
     * v2.70.0 调整优先级：Edge 神经语音（缓存 → 在线合成）永远优先于旧的百度配音缓存，
     * 避免升级后仍播放旧版本留下的机器味音频；链路：
     * Edge缓存 → 在线Edge(重试) → 百度缓存 → 在线百度 → 有道 → 系统引擎。
     */
    private void playAlbumZh(final int idx, final int tok) {
        if (!mAlbumMode || idx != mAlbumIndex || idx < 0 || idx >= mAlbumWords.size()) return;
        final AlbumWord w = mAlbumWords.get(idx);
        final Runnable afterDone = new Runnable() { @Override public void run() { onStageItemDone(idx, tok); } };
        if (w.zhText == null || w.zhText.length() == 0) { onStageItemDone(idx, tok); return; }
        final File hdF = zhHdFile(w.zhText);
        final boolean online = netAvailable();
        final boolean wantNet = !"system".equals(mCfgZhSource);

        // v2.77.0 断网：本地离线包优先，绝不在每个词上等 socket 超时
        if (!online) {
            if (hdF != null) { playAlbumFile(hdF, afterDone); return; }
            playAlbumZhSystem(idx, tok);
            return;
        }

        // v2.78.0 联网流式：不再依赖本地缓存文件，直接在线合成播放
        if (wantNet) { playAlbumZhOnline(idx, tok, hdF, afterDone); return; }

        // ① 已预取的云端音频（百度 64kbps / 有道）→ 直接播，零延迟
        if (wantNet) {
            File netF = new File(mAlbumCacheDir, "zh_" + w.key + "_net.mp3");
            if (!(netF.exists() && netF.length() > 200)) netF = new File(mAlbumCacheDir, "zh_" + w.key + "_net0.mp3");
            if (!(netF.exists() && netF.length() > 200)) netF = new File(mAlbumCacheDir, "zh_" + w.key + "_yd.mp3");
            if (netF.exists() && netF.length() > 200) { playAlbumFile(netF, afterDone); return; }
        }

        // ② 在线合成：Edge 神经语音（连续失败 3 次后本轮不再尝试）→ 百度 → 有道 → 本地包 → 手机语音
        if (wantNet && sEdgeFails < 3) {
            new Thread(new Runnable() {
                @Override public void run() {
                    File ef = new File(mAlbumCacheDir, "zh_" + w.key + "_" + zhSuffix() + ".mp3");
                    boolean ok = edgeTtsToFileRetry(w.zhText, edgeVoiceName(), edgeRatePct(), ef);
                    if (ok && mAlbumMode && mAlbumIndex == idx) {
                        mHandler.post(new Runnable() {
                            @Override public void run() {
                                if (!mAlbumMode || mAlbumIndex != idx) return;
                                File f2 = new File(mAlbumCacheDir, "zh_" + w.key + "_" + zhSuffix() + ".mp3");
                                if (f2.exists() && f2.length() > 400) { playAlbumFile(f2, afterDone); return; }
                                playAlbumZhOnline(idx, tok, hdF, afterDone);
                            }
                        });
                        return;
                    }
                    if (!ok) sEdgeFails++;
                    if (mAlbumMode && mAlbumIndex == idx) {
                        mHandler.post(new Runnable() {
                            @Override public void run() {
                                if (!mAlbumMode || mAlbumIndex != idx) return;
                                playAlbumZhOnline(idx, tok, hdF, afterDone);
                            }
                        });
                    }
                }
            }, "edge-tts-play").start();
            return;
        }
        if (wantNet) { playAlbumZhOnline(idx, tok, hdF, afterDone); return; }
        if (hdF != null) { playAlbumFile(hdF, afterDone); return; }
        playAlbumZhSystem(idx, tok);
    }

    /**
     * v2.77.0 在线中文配音：百度整句（64kbps）→ 有道（24kHz，仅短词）→ 本地离线包 → 手机语音。
     * 旧版把 16kbps 的离线包放在最前面，导致云端更好的音质永远用不上。
     */
    private void playAlbumZhOnline(final int idx, final int tok, final File hdF, final Runnable afterDone) {
        if (!mAlbumMode || idx != mAlbumIndex || idx < 0 || idx >= mAlbumWords.size()) return;
        final AlbumWord w = mAlbumWords.get(idx);
        Runnable fallToHd = new Runnable() {
            @Override public void run() {
                if (!mAlbumMode || mAlbumIndex != idx) return;
                if (hdF != null && hdF.exists()) { playAlbumFile(hdF, afterDone); return; }
                playAlbumZhSystem(idx, tok);
            }
        };
        Runnable fallToYd = new Runnable() {
            @Override public void run() {
                if (!mAlbumMode || mAlbumIndex != idx) return;
                String yu = youdaoZhUrl(w.zhText);
                if (yu != null) { playAlbumUrl(yu, afterDone, fallToHd); } else { fallToHd.run(); }
            }
        };
        String nu = zhNetUrl(w.zhText);
        if (nu != null) { playAlbumUrl(nu, afterDone, fallToYd); } else { fallToYd.run(); }
    }

    /** ③ 手机自带语音引擎合成（再失败退回有道网络音） */
    private void playAlbumZhSystem(final int idx, final int tok) {
        if (!mAlbumMode || idx != mAlbumIndex || idx < 0 || idx >= mAlbumWords.size()) return;
        final AlbumWord w = mAlbumWords.get(idx);
        final Runnable afterDone = new Runnable() { @Override public void run() { onStageItemDone(idx, tok); } };
        if (mTtsReady && w.zhText != null && w.zhText.length() > 0) {
            final String utt = "zh_" + w.key;
            final File wav = new File(mAlbumCacheDir, utt + ".wav");
            try { if (wav.exists()) wav.delete(); } catch (Throwable ignored) {}
                releasePlayer();
                mZhPendingUtt = utt;
                try {
                    // synthesizeToFile(CharSequence, Bundle, File, String) 自 API 21 起可用；
                    // 旧的 (String, HashMap, File, String) 重载在 compileSdk 33（API 33）已移除，故统一用新重载。
                    mTts.synthesizeToFile(w.zhText, null, wav, utt);
                // 超时兜底：部分机型不回调 onDone，2.5s 后自行续播
                if (mHandler != null) mHandler.postDelayed(new Runnable() {
                    @Override public void run() {
                        if (!mAlbumMode || mAlbumIndex != idx) return;
                        if (mZhPendingUtt.equals(utt)) {
                            mZhPendingUtt = "";
                            if (wav.exists() && wav.length() > 0) {
                                playAlbumFile(wav, new Runnable() {
                                    @Override public void run() { onStageItemDone(idx, tok); }
                                });
                            } else {
                                playAlbumUrl("https://dict.youdao.com/dictvoice?audio=" + uriEncode(w.zhText) + "&le=zh",
                                        new Runnable() { @Override public void run() { onStageItemDone(idx, tok); } });
                            }
                        }
                    }
                }, 2500);
                return;
            } catch (Throwable e) {
                mZhPendingUtt = "";
            }
        }
        // 回退：网络中文语音（有道 le=zh）经 MediaPlayer 播放
        playAlbumUrl("https://dict.youdao.com/dictvoice?audio=" + uriEncode(w.zhText) + "&le=zh", afterDone);
    }

    private void onZhSynthesized(final String id) {
        if (!mAlbumMode) return;
        if (mHandler != null) {
            mHandler.post(new Runnable() {
                @Override public void run() {
                    if (!mZhPendingUtt.equals(id)) return; // 已被超时逻辑消费
                    mZhPendingUtt = "";
                    File wav = new File(mAlbumCacheDir, id + ".wav");
                    if (wav.exists() && wav.length() > 0) {
                        final int idx = mAlbumIndex;
                        final int tok = mStageToken;
                        playAlbumFile(wav, new Runnable() {
                            @Override public void run() { onStageItemDone(idx, tok); }
                        });
                    } else {
                        onStageItemDone(mAlbumIndex, mStageToken);
                    }
                }
            });
        }
    }

    private void afterAlbumWord(final int idx) {
        if (!mAlbumMode || idx != mAlbumIndex) return;
        final int next = idx + 1;
        if (next >= mAlbumWords.size()) { finishAlbum(); return; }
        // v2.66.0：词间间隔改用 JS 下发的 wordGap（之前写死估算值 → 改词间秒数没反应）
        mHandler.postDelayed(new Runnable() {
            @Override public void run() {
                if (!mAlbumMode || mAlbumIndex != idx) return;
                if (mPaused) { mAlbumPendingNext = next; return; }
                playAlbumWord(next);
            }
        }, mCfgWordGapMs);
        prefetchAhead(mAlbumWords, next, next + 8); // 滚动预取后续词音频
    }

    private void playAlbumFile(final File fx, final Runnable onDone) {
        releasePlayer();
        requestFocus();
        acquireWakeLock();
        try {
            mPlayer = new MediaPlayer();
            setAudioAttrs(mPlayer);
            mPlayer.setWakeMode(this, PowerManager.PARTIAL_WAKE_LOCK);
            mPlayer.setDataSource(fx.getAbsolutePath());
            mPlayer.setOnPreparedListener(new MediaPlayer.OnPreparedListener() {
                @Override public void onPrepared(MediaPlayer mp) {
                    mHasPlayed = true;
                    applyRateAlbum();
                    try { if (!mPaused) mp.start(); } catch (Throwable e) { if (onDone != null) onDone.run(); }
                }
            });
            mPlayer.setOnCompletionListener(new MediaPlayer.OnCompletionListener() {
                @Override public void onCompletion(MediaPlayer mp) { if (onDone != null) onDone.run(); }
            });
            mPlayer.setOnErrorListener(new MediaPlayer.OnErrorListener() {
                @Override public boolean onError(MediaPlayer mp, int what, int extra) { if (onDone != null) onDone.run(); return true; }
            });
            mPlayer.prepareAsync();
        } catch (Throwable e) {
            if (onDone != null) onDone.run();
        }
    }

    private void playAlbumUrl(final String url, final Runnable onDone) {
        playAlbumUrl(url, onDone, null);
    }

    /** playAlbumUrl 带失败回调版本（v2.66.0：网络配音失败时用于继续回退，避免整链卡死） */
    private void playAlbumUrl(final String url, final Runnable onDone, final Runnable onFail) {
        if (url == null || url.length() == 0) { if (onDone != null) onDone.run(); return; }
        releasePlayer();
        requestFocus();
        acquireWakeLock();
        try {
            mPlayer = new MediaPlayer();
            setAudioAttrs(mPlayer);
            mPlayer.setWakeMode(this, PowerManager.PARTIAL_WAKE_LOCK);
            mPlayer.setDataSource(url);
            mPlayer.setOnPreparedListener(new MediaPlayer.OnPreparedListener() {
                @Override public void onPrepared(MediaPlayer mp) {
                    mHasPlayed = true;
                    applyRateAlbum();
                    try { if (!mPaused) mp.start(); } catch (Throwable e) {
                        if (onFail != null) onFail.run(); else if (onDone != null) onDone.run();
                    }
                }
            });
            mPlayer.setOnCompletionListener(new MediaPlayer.OnCompletionListener() {
                @Override public void onCompletion(MediaPlayer mp) { if (onDone != null) onDone.run(); }
            });
            mPlayer.setOnErrorListener(new MediaPlayer.OnErrorListener() {
                @Override public boolean onError(MediaPlayer mp, int what, int extra) {
                    if (onFail != null) onFail.run(); else if (onDone != null) onDone.run();
                    return true;
                }
            });
            mPlayer.prepareAsync();
        } catch (Throwable e) {
            if (onFail != null) onFail.run(); else if (onDone != null) onDone.run();
        }
    }

    private void downloadToFile(final String url, final File target, final Runnable onDone) {
        if (url == null || url.length() == 0) { if (onDone != null) onDone.run(); return; }
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    URL u = new URL(url);
                    HttpURLConnection c = (HttpURLConnection) u.openConnection();
                    c.setConnectTimeout(15000);
                    c.setReadTimeout(20000);
                    c.setRequestProperty("User-Agent", "Mozilla/5.0");
                    c.connect();
                    InputStream in = new BufferedInputStream(c.getInputStream());
                    FileOutputStream out = new FileOutputStream(target);
                    byte[] buf = new byte[8192];
                    int n;
                    while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                    out.close();
                    in.close();
                    c.disconnect();
                } catch (Throwable e) {
                    try { if (target != null && target.exists()) target.delete(); } catch (Throwable ignored) {}
                }
                if (mHandler != null) mHandler.post(onDone);
                else if (onDone != null) onDone.run();
            }
        }).start();
    }

    private void finishAlbum() {
        mAlbumMode = false;
        mPaused = true;
        mZhPendingUtt = "";
        releasePlayer();
        updateSessionState(PlaybackState.STATE_PAUSED);
        updateNotification();
        emit("", "album_end");
    }

    private void stopAlbumWord() {
        mAlbumPendingNext = -1;
        mZhPendingUtt = "";
        mStageToken++;   // 让正在播放的这一遍的所有回调失效，避免停/跳词后又被旧回调推进
        releasePlayer();
        if (mTts != null) { try { mTts.stop(); } catch (Throwable ignored) {} }
    }

    private void applyRateAlbum() {
        if (mPlayer == null) return;
        if (Build.VERSION.SDK_INT < 23) return;
        try {
            float r = Math.max(0.5f, Math.min(2.5f, mAlbumRate));
            android.media.PlaybackParams p = new android.media.PlaybackParams();
            p.setSpeed(r);
            mPlayer.setPlaybackParams(p);
        } catch (Throwable ignored) {}
    }

    private void updateAlbumState(int state, int pos, int dur) {
        if (mSession == null) return;
        try {
            applySessionState(state, pos, dur);
            applySessionMetadata(dur);
            emitPlaybackState(state);
        } catch (Throwable ignored) {}
    }

    // ================= v2.65.0 File Album：整库合成单一 WAV 文件 =================

    /** 读取整库 JSON（传路径则按路径读文件，规避 Binder 事务上限） */
    private String readAlbumJson(String json) {
        if (json == null || json.length() == 0) return null;
        if (json.startsWith("/") && new File(json).exists()) {
            try {
                java.io.FileInputStream fis = new java.io.FileInputStream(json);
                java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
                byte[] bbuf = new byte[4096];
                int bn;
                while ((bn = fis.read(bbuf)) > 0) bos.write(bbuf, 0, bn);
                fis.close();
                return new String(bos.toByteArray(), "UTF-8");
            } catch (Throwable e) {
                Log.e(TAG, "read album file failed", e);
                return null;
            }
        }
        return json;
    }

    /** v2.65.0 入口：解析整库 JSON → 命中缓存直接播 → 否则后台合成单一 WAV */
    private void startAlbumFile(String json) {
        startWordCast(json);
    }

    /** v4.0.0：把一条听读队列交给曲目化内核（每个词 = 一首可切歌的曲目） */
    private void startWordCast(String jsonOrPath) {
        String parsed = readAlbumJson(jsonOrPath);
        if (parsed == null) {
            // v4.0.1：队列读取失败必须可见（此前是静默 no-op，用户看起来就是「点了没反应」）
            emit("", "listen_error:queue_read_failed");
            return;
        }
        try {
            org.json.JSONObject root = new org.json.JSONObject(parsed);
            String name = root.optString("album", "高考词汇");
            float rate = (float) root.optDouble("rate", 1.0);
            String loop = root.optString("loop", "list");
            mFileLoopOrder = loop;
            mCfgEnRepeat = Math.max(1, Math.min(5, root.optInt("enRepeat", 1)));
            mCfgZhRepeat = Math.max(0, Math.min(3, root.optInt("zhRepeat", 1)));
            mCfgOrder = root.optString("order", "en-zh");
            if (!"zh-en".equals(mCfgOrder) && !"en".equals(mCfgOrder)) mCfgOrder = "en-zh";
            mCfgInnerGapMs = Math.max(0, Math.min(3000, root.optInt("innerGapMs", 600)));
            mCfgWordGapMs = Math.max(0, Math.min(9000, root.optInt("wordGapMs", 2000)));
            String zs = root.optString("zhSource", "auto");
            mCfgZhSource = ("system".equals(zs) || "net".equals(zs)) ? zs : "auto";
            mCfgZhVoice = Math.max(0, Math.min(9, root.optInt("zhVoice", 0)));
            org.json.JSONArray words = root.optJSONArray("words");
            if (words == null || words.length() == 0) return;
            ArrayList<AlbumWord> list = new ArrayList<AlbumWord>();
            for (int i = 0; i < words.length(); i++) {
                org.json.JSONObject o = words.getJSONObject(i);
                String w = o.optString("word", "");
                String m = o.optString("meaning", "");
                String e = o.optString("enUrl", "");
                String z = o.optString("zhText", m);
                if (w == null || w.length() == 0) continue;
                list.add(new AlbumWord(w, m, e, z));
            }
            if (list.isEmpty()) return;
            int startIdx = root.optInt("index", 0);
            if (startIdx < 0) startIdx = 0;
            if (startIdx >= list.size()) startIdx = 0;
            ensureCast();
            if (mCast == null) {
                // v4.0.1：内核不可用 → 上报错误，前端看门狗会自动回退到应用内逐词播放
                emit("", "listen_error:cast_unavailable");
                return;
            }
            mBuildCancel = true;
            mBuildGen++;
            try { stopAlbumWord(); } catch (Throwable ignored) {}
            releasePlayer();
            mAlbumMode = true;
            mFileMode = false;
            mAlbumWords = list;
            mAlbumTotal = list.size();
            mAlbumName = name;
            mAlbum = name;
            mAlbumRate = Math.max(0.5f, Math.min(2.5f, rate));
            mFileRate = mAlbumRate;
            mFileLoop = !"off".equals(loop);
            mAlbumIndex = startIdx;
            mPaused = false;
            mHasPlayed = true;
            mTitle = list.get(startIdx).word;
            mArtist = shortMeaning(list.get(startIdx).meaning);
            sPosition = 0;
            sDuration = 0;
            mPrefetchedUpto = -1;
            mWordCfgKey = mCfgEnRepeat + "|" + mCfgZhRepeat + "|" + mCfgOrder + "|"
                    + mCfgInnerGapMs + "|" + mCfgWordGapMs + "|" + mCfgZhSource + "|"
                    + mCfgZhVoice + "|sr" + OUT_SR;
            mBuildCancel = false;
            requestFocus();
            acquireWakeLock();
            updateNotification();
            mCast.start(list, startIdx, name, mFileLoop, mAlbumRate);
            emit("", "album_index:" + startIdx);
        } catch (Throwable e) {
            Log.e(TAG, "startWordCast failed", e);
            // v4.0.1：起播异常上报（界面提示 + 触发前端回退），绝不静默失败
            try {
                emit("", "listen_error:" + e.getClass().getSimpleName()
                        + (e.getMessage() == null ? "" : (":" + e.getMessage())));
            } catch (Throwable ignored) {
            }
        }
    }

    /** v4.0.0：合成单个词的音频文件（英文×N + 间隔 + 中文×M + 词间静音），带磁盘缓存 */
    private File wordWavFor(int idx) {
        try {
            if (mAlbumWords == null || idx < 0 || idx >= mAlbumWords.size()) return null;
            AlbumWord w = mAlbumWords.get(idx);
            String ck = sha1(mWordCfgKey + "|" + w.key + "|" + (w.word == null ? "" : w.word)
                    + "|" + (w.zhText == null ? "" : w.zhText));
            File out = new File(mAlbumWavDir, "w_" + ck + ".wav");
            if (out.exists() && out.length() > 200) return out;
            File tmp = new File(mAlbumWavDir, "w_" + ck + ".tmp");
            java.io.RandomAccessFile raf = null;
            try {
                raf = new java.io.RandomAccessFile(tmp, "rw");
                raf.setLength(0);
                raf.seek(44);
                boolean enSilent = false;
                for (int rep = 0; rep < mCfgEnRepeat; rep++) {
                    if (mBuildCancel) { raf.close(); tmp.delete(); return null; }
                    File enF = new File(mAlbumCacheDir, "en_" + w.key + ".mp3");
                    boolean ok = (enF.exists() && enF.length() > 200) || ensureEnAudio(w);
                    if (ok) ok = appendAudioPcm(raf, enF);
                    if (!ok) { enSilent = true; appendSilence(raf, 700); }
                    if (rep < mCfgEnRepeat - 1 && mCfgInnerGapMs > 0) appendSilence(raf, mCfgInnerGapMs);
                }
                if (!"en".equals(mCfgOrder) && mCfgZhRepeat > 0) {
                    if (mCfgInnerGapMs > 0 && !enSilent) appendSilence(raf, mCfgInnerGapMs);
                    for (int rep = 0; rep < mCfgZhRepeat; rep++) {
                        if (mBuildCancel) { raf.close(); tmp.delete(); return null; }
                        boolean ok = appendZhAudio(raf, w) || (ensureZhAudio(w) && appendZhAudio(raf, w));
                        if (!ok) appendSilence(raf, 600);
                        if (rep < mCfgZhRepeat - 1 && mCfgInnerGapMs > 0) appendSilence(raf, mCfgInnerGapMs);
                    }
                }
                appendSilence(raf, Math.max(250, Math.min(3000, mCfgWordGapMs)));
                writeWavHeader(raf);
                raf.close();
                raf = null;
                if (out.exists()) out.delete();
                if (!tmp.renameTo(out)) { tmp.delete(); return null; }
                return out;
            } catch (Throwable e) {
                try { if (raf != null) raf.close(); } catch (Throwable ignored) {}
                try { tmp.delete(); } catch (Throwable ignored) {}
                return null;
            }
        } catch (Throwable e) {
            return null;
        }
    }

    /** v2.74.0：Edge 连续失败即熔断 10 分钟，避免每个词都先等一次网络超时把听读拖成卡顿 */
    private static volatile int sEdgeFail = 0;
    private static volatile long sEdgeBlockUntil = 0;

    /** 中文音频文件名后缀：区分不同发音源 / 音色，避免切源后复用错预取缓存 */
    private String zhSuffix() {
        return ("system".equals(mCfgZhSource) ? "sys" : "e" + mCfgZhVoice);
    }

    /* ==================================================================
       v2.75.0 高清中文语音包（彻底解决「中文人机味」）
       旧链路的中文全部是 16kHz 拼接式合成：百度 gettts 实测采样率 16000、
       8kHz 以上完全没有能量（听感发闷、齿音缺失），且 per 音色参数实测无效
       —— 换任何「音色」返回的字节完全相同；微软 Edge 神经语音接口已对全部
       客户端返回 403（实测 5 种 Sec-MS-GEC / 版本组合均为 403 Forbidden），
       在线拿不到神经语音。
       改为构建期用 Piper zh_CN-huayan（22.05kHz VITS 神经模型）离线生成
       全量词库释义音频（6337 条），随 APK 内置、首次启动解压到 filesDir。
       播放链路变为：内置高清包 → 在线百度 → 手机语音引擎，音质不再随网络波动。
       ================================================================== */
    private static final String ZH_PACK_ZIP = "zhvoice.zip";
    private static final int ZH_PACK_VERSION = 1;
    /** 语音包整包体积下限：低于此值视为半截包/错误页，必须重下 */
    private static final long ZH_PACK_MIN_BYTES = 8L * 1024L * 1024L;
    /** 下载源：只放仓库根 zhvoice.zip，走 jsDelivr 多节点（国内可达，单文件 <20MB 限制内） */
    private static final String[] ZH_PACK_URLS = {
            "https://cdn.jsdelivr.net/gh/xdbzys/gaokao-vocab@master/zhvoice.zip",
            "https://fastly.jsdelivr.net/gh/xdbzys/gaokao-vocab@master/zhvoice.zip",
            "https://gcore.jsdelivr.net/gh/xdbzys/gaokao-vocab@master/zhvoice.zip"
    };
    private static volatile int sZhPackCount = 0;
    private static volatile boolean sZhPackTried = false;

    /* ===== v2.77.0 离线语音开关（默认关闭：中文日常走云端，不占手机空间） ===== */
    private static final String VOICE_PREFS = "gaokao_voice";
    private static final String PREF_ZH_OFFLINE = "zh_offline_enabled";

    /** 是否允许使用/下载离线语音包（用户主动开启才为 true） */
    static boolean zhOfflineEnabled(android.content.Context ctx) {
        try {
            android.content.SharedPreferences sp =
                    ctx.getSharedPreferences(VOICE_PREFS, android.content.Context.MODE_PRIVATE);
            return sp.getBoolean(PREF_ZH_OFFLINE, false);
        } catch (Throwable e) { return false; }
    }

    /** 设置离线语音开关；关闭时顺带清掉已解压的包，立刻释放空间 */
    static void setZhOfflineEnabled(android.content.Context ctx, boolean on) {
        try {
            android.content.SharedPreferences sp =
                    ctx.getSharedPreferences(VOICE_PREFS, android.content.Context.MODE_PRIVATE);
            sp.edit().putBoolean(PREF_ZH_OFFLINE, on).apply();
        } catch (Throwable ignored) {}
        if (!on) clearZhPack(ctx);
    }

    /** 语音包占用字节数（解压后的目录体积） */
    static long zhPackBytes(android.content.Context ctx) {
        long total = 0;
        try {
            File dir = new File(ctx.getFilesDir(), "zhvoice");
            File[] fs = dir.listFiles();
            if (fs != null) for (File f : fs) { try { total += f.length(); } catch (Throwable ignored) {} }
            File zip = new File(ctx.getCacheDir(), ZH_PACK_ZIP);
            if (zip.exists()) total += zip.length();
        } catch (Throwable ignored) {}
        return total;
    }

    /** 删除已下载的语音包与解压目录，释放空间 */
    static void clearZhPack(android.content.Context ctx) {
        try {
            File dir = new File(ctx.getFilesDir(), "zhvoice");
            File[] fs = dir.listFiles();
            if (fs != null) for (File f : fs) { try { f.delete(); } catch (Throwable ignored) {} }
            try { dir.delete(); } catch (Throwable ignored) {}
            File zip = new File(ctx.getCacheDir(), ZH_PACK_ZIP);
            if (zip.exists()) { try { zip.delete(); } catch (Throwable ignored) {} }
        } catch (Throwable ignored) {}
        sZhPackCount = 0;
        sZhPackTried = false;
    }

    /** 用户点了「立即下载」：服务已在运行就马上准备，否则等下次播放时自动准备（避免为下载单起前台服务） */
    static boolean requestZhPack() {
        PlayerService s = sInst;
        if (s == null || s.mZhPackDir == null) return false;
        if (sZhPackCount > 0) return true;
        try {
            new Thread(new Runnable() {
                @Override public void run() { try { PlayerService p = sInst; if (p != null) p.ensureZhPack(); } catch (Throwable ignored) {} }
            }, "zh-pack-req").start();
            return true;
        } catch (Throwable e) { return false; }
    }

    /** 中文朗读文本 → 语音包文件名。双 FNV-1a 32bit（正序 + 逆序），与前端 zhVoiceHash() 逐字节一致 */
    static String zhPackName(String text) {
        byte[] b;
        try { b = String.valueOf(text).getBytes("UTF-8"); }
        catch (Throwable e) { b = String.valueOf(text).getBytes(); }
        int h1 = 0x811c9dc5;
        int h2 = 0x01000193;
        for (int i = 0; i < b.length; i++) {
            h1 = (h1 ^ (b[i] & 0xff)) * 16777619;
            h2 = (h2 ^ (b[b.length - 1 - i] & 0xff)) * 16777619;
        }
        return "zh_hd_" + String.format("%08x", h1) + String.format("%08x", h2) + ".ogg";
    }

    /**
     * 准备高清语音包（后台线程调用，幂等）：
     * 已解压 → 直接返回；否则从 jsDelivr 多节点下载整包 → 解压到 filesDir/zhvoice。
     * 体积约 15.7MB，失败只在本次进程内记一次，避免每个词都重试拖慢听读。
     */
    private synchronized void ensureZhPack() {
        if (mZhPackDir == null || sZhPackCount > 0) return;
        File stamp = new File(mZhPackDir, ".pack_v" + ZH_PACK_VERSION);
        if (stamp.exists()) {
            String[] fs = mZhPackDir.list();
            if (fs != null && fs.length > 100) { sZhPackCount = fs.length; return; }
        }
        if (sZhPackTried) return;
        sZhPackTried = true;

        File zip = new File(getCacheDir(), ZH_PACK_ZIP);
        boolean have = zip.exists() && zip.length() >= ZH_PACK_MIN_BYTES;
        if (!have) {
            for (int i = 0; i < ZH_PACK_URLS.length && !have; i++) {
                try { emit("", "zhpack:downloading:" + (i + 1) + "/" + ZH_PACK_URLS.length); } catch (Throwable ignored) {}
                try {
                    if (downloadToFileSync(ZH_PACK_URLS[i], zip) && zip.length() >= ZH_PACK_MIN_BYTES) have = true;
                } catch (Throwable ignored) {}
            }
        }
        if (!have) {
            try { emit("", "zhpack:failed"); } catch (Throwable ignored) {}
            return;
        }

        int n = 0;
        java.util.zip.ZipInputStream zis = null;
        try {
            mZhPackDir.mkdirs();
            zis = new java.util.zip.ZipInputStream(new java.io.FileInputStream(zip));
            java.util.zip.ZipEntry e;
            byte[] buf = new byte[16384];
            while ((e = zis.getNextEntry()) != null) {
                String name = e.getName();
                if (name == null || name.length() == 0 || name.endsWith("/")) continue;
                int slash = name.lastIndexOf('/');
                if (slash >= 0) name = name.substring(slash + 1);
                if (name.startsWith(".")) continue;
                File out = new File(mZhPackDir, name);
                java.io.FileOutputStream fos = new java.io.FileOutputStream(out);
                try {
                    int r;
                    while ((r = zis.read(buf, 0, buf.length)) > 0) fos.write(buf, 0, r);
                } finally {
                    try { fos.close(); } catch (Throwable ignored) {}
                }
                n++;
            }
            if (n > 100) { try { stamp.createNewFile(); } catch (Throwable ignored) {} }
        } catch (Throwable e) {
            n = 0;
        } finally {
            try { if (zis != null) zis.close(); } catch (Throwable ignored) {}
        }
        sZhPackCount = n;
        try { emit("", n > 100 ? ("zhpack:ready:" + n) : "zhpack:failed"); } catch (Throwable ignored) {}
        if (n > 100) { try { zip.delete(); } catch (Throwable ignored) {} }
    }

    /** 查内置高清中文语音文件；未就绪 / 无对应文本返回 null */
    private File zhHdFile(String text) {
        if (text == null || text.length() == 0 || mZhPackDir == null) return null;
        File f = new File(mZhPackDir, zhPackName(text));
        return (f.exists() && f.length() > 300) ? f : null;
    }

    /** 供桥接层：按朗读文本取内置高清音频绝对路径，没有返回空串 */
    public static String localZhPath(String text) {
        PlayerService s = sInst;
        if (s == null || text == null || text.length() == 0) return "";
        try {
            File f = s.zhHdFile(text);
            return f == null ? "" : f.getAbsolutePath();
        } catch (Throwable e) { return ""; }
    }

    /** 供桥接层：语音包已解压的文件条数（0 = 尚未就绪） */
    public static int zhPackCount() { return sZhPackCount; }


    /* ==================================================================
       v2.68.0 微软 Edge 神经语音（与 Edge 浏览器朗读同源，番茄小说级音质）
       旧方案 fanyi.baidu.com/gettts 的 per 音色参数实测无效（不同音色返回
       完全相同的音频），这就是「中文听着还是机器味」的根因。
       Edge TTS 是真正的神经网络音色：晓晓 / 云希 / 晓伊，断网或接口失败
       自动回退 百度配音 → 手机自带语音引擎，保证一定有声音。
       ================================================================== */
    private static final String EDGE_HOST = "speech.platform.bing.com";
    private static final String EDGE_PATH = "/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=6A5AA1D4EAFF4E9FB37E23D68491D6F4";
    private static final String EDGE_GEC_VERSION = "1-141.0.2279.2";
    private static final String EDGE_ORIGIN = "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold";
    private static final String EDGE_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0";

    /** 音色映射：zhVoice 0 晓晓（女·自然·推荐） / 3 云希（男声） / 4 晓伊（女·活力） */
    private String edgeVoiceName() {
        if (mCfgZhVoice == 3) return "zh-CN-YunxiNeural";
        if (mCfgZhVoice == 4) return "zh-CN-XiaoyiNeural";
        return "zh-CN-XiaoxiaoNeural";
    }

    /** 语速 → Edge SSML 的 rate 百分比（例如 1.25x → +25%） */
    private String edgeRatePct() {
        int pct = Math.round((mAlbumRate - 1f) * 100);
        return (pct >= 0 ? "+" : "") + pct + "%";
    }

    /**
     * v2.98.0 拟人化：按音色给一个轻微、固定的基调偏移，避免所有音色一个平板调子。
     * 云希（男声）略降显稳重，晓晓 / 晓伊保持自然女声基调；幅度很小（-4%~+2%），
     * 不会像机器人刻意拉高或压低，只是把机械的"零起伏"去掉。
     */
    private String edgePitchPct() {
        if (mCfgZhVoice == 3) return "-4%";   // 云希男声
        return "+1%";                          // 晓晓 / 晓伊女声
    }

    private static byte[] edgeRandomBytes(int n) {
        byte[] b = new byte[n];
        new java.util.Random().nextBytes(b);
        return b;
    }

    private static String edgeRandomHex(int n) {
        char[] hex = "0123456789abcdef".toCharArray();
        StringBuilder sb = new StringBuilder(n);
        java.util.Random r = new java.util.Random();
        for (int i = 0; i < n; i++) sb.append(hex[r.nextInt(16)]);
        return sb.toString();
    }

    private static String edgeTimestamp() {
        try {
            return new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", java.util.Locale.US)
                    .format(new java.util.Date());
        } catch (Throwable e) {
            return "2026-01-01T00:00:00.000Z";
        }
    }

    private static String edgeReadLine(java.io.InputStream is) throws java.io.IOException {
        StringBuilder sb = new StringBuilder();
        while (true) {
            int c = is.read();
            if (c < 0) return sb.length() == 0 ? null : sb.toString();
            if (c == '\n') return sb.toString().replaceAll("\r$", "");
            sb.append((char) c);
        }
    }

    private static String edgeXmlEscape(String s) {
        if (s == null) return "";
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("'", "&apos;");
    }

    /** Edge TTS 鉴权：Sec-MS-GEC = SHA256(向下取整到5分钟的Windows文件时间 + TrustedClientToken) 大写十六进制 */
    private static String edgeSecGec() {
        try {
            long seconds = System.currentTimeMillis() / 1000L + 11644473600L;
            seconds -= seconds % 300;
            String input = (seconds * 10000000L) + "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
            byte[] d = md.digest(input.getBytes("US-ASCII"));
            StringBuilder sb = new StringBuilder(d.length * 2);
            for (byte b : d) sb.append(String.format("%02X", b));
            return sb.toString();
        } catch (Throwable e) {
            return "";
        }
    }

    /** 写一帧 WebSocket 文本帧（客户端帧必须带掩码） */
    private static void edgeWsWriteText(java.io.OutputStream os, String text) throws java.io.IOException {
        byte[] data = text.getBytes("UTF-8");
        byte[] mask = edgeRandomBytes(4);
        java.io.ByteArrayOutputStream h = new java.io.ByteArrayOutputStream();
        h.write(0x81); // FIN + text
        int len = data.length;
        if (len < 126) {
            h.write(0x80 | len);
        } else if (len < 65536) {
            h.write(0x80 | 126);
            h.write((len >> 8) & 0xff);
            h.write(len & 0xff);
        } else {
            h.write(0x80 | 127);
            for (int i = 7; i >= 0; i--) h.write((i < 4) ? 0 : 0); // 4GB 内不会走到这里
        }
        h.write(mask, 0, 4);
        for (int i = 0; i < len; i++) data[i] = (byte) (data[i] ^ mask[i & 3]);
        os.write(h.toByteArray());
        os.write(data);
        os.flush();
    }

    /** 读一帧 WebSocket 帧头，返回 [opcode, len]；连接关闭返回 null */
    private static int[] edgeWsReadHeader(java.io.InputStream is) throws java.io.IOException {
        int b1 = is.read();
        if (b1 < 0) return null;
        int b2 = is.read();
        if (b2 < 0) return null;
        int opcode = b1 & 0x0f;
        long len = b2 & 0x7f;
        if (len == 126) {
            int a = is.read(), b = is.read();
            if (a < 0 || b < 0) return null;
            len = ((a & 0xff) << 8) | (b & 0xff);
        } else if (len == 127) {
            len = 0;
            for (int i = 0; i < 8; i++) {
                int c = is.read();
                if (c < 0) return null;
                len = (len << 8) | (c & 0xff);
            }
        }
        if (len > 8 * 1024 * 1024) return null;
        return new int[]{opcode, (int) len};
    }

    /**
     * 微软 Edge 神经语音合成：成功把 MP3 写入 out 并返回 true；失败返回 false。
     * 走 Edge 浏览器同款 WebSocket 接口，24kHz 神经音色，无需任何账号鉴权。
     */
    private boolean edgeTtsToFile(String text, String voice, String ratePct, File out) {
        javax.net.ssl.SSLSocket sock = null;
        try {
            javax.net.ssl.SSLSocketFactory f =
                    (javax.net.ssl.SSLSocketFactory) javax.net.ssl.SSLSocketFactory.getDefault();
            sock = (javax.net.ssl.SSLSocket) f.createSocket(EDGE_HOST, 443);
            sock.setSoTimeout(15000);
            try { sock.setTcpNoDelay(true); } catch (Throwable ignored) {}
            sock.startHandshake();
            java.io.OutputStream os = sock.getOutputStream();
            java.io.InputStream is = new java.io.BufferedInputStream(sock.getInputStream());

            String gec = edgeSecGec();
            String req = "GET " + EDGE_PATH + "&ConnectionId=" + edgeRandomHex(32)
                    + (gec.length() > 0 ? "&Sec-MS-GEC=" + gec + "&Sec-MS-GEC-Version=" + EDGE_GEC_VERSION : "")
                    + " HTTP/1.1\r\n"
                    + "Host: " + EDGE_HOST + "\r\n"
                    + "Connection: Upgrade\r\n"
                    + "Upgrade: websocket\r\n"
                    + "Sec-WebSocket-Key: " + android.util.Base64.encodeToString(edgeRandomBytes(16), android.util.Base64.NO_WRAP)
                    + "\r\n"
                    + "Sec-WebSocket-Version: 13\r\n"
                    + "Origin: " + EDGE_ORIGIN + "\r\n"
                    + "User-Agent: " + EDGE_UA + "\r\n"
                    + "Pragma: no-cache\r\n"
                    + "Cache-Control: no-cache\r\n\r\n";
            os.write(req.getBytes("UTF-8"));
            os.flush();

            String status = edgeReadLine(is);
            if (status == null || !status.contains("101")) return false;
            while (true) {
                String l = edgeReadLine(is);
                if (l == null || l.length() == 0) break;
            }

            String ts = edgeTimestamp();
            String cfg = "X-Timestamp:" + ts + "\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n"
                    + "{\"context\":{\"synthesis\":{\"audio\":{\"metadataoptions\":"
                    + "{\"sentenceBoundaryEnabled\":\"false\",\"wordBoundaryEnabled\":\"false\"},"
                    + "\"outputFormat\":\"audio-24khz-48kbitrate-mono-mp3\"}}}}";
            edgeWsWriteText(os, cfg);

            String ssml = "X-RequestId:" + edgeRandomHex(16) + "\r\nContent-Type:application/ssml+xml\r\n"
                    + "X-Timestamp:" + ts + "Z\r\nPath:ssml\r\n\r\n"
                    + "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'>"
                    + "<voice name='" + voice + "'>"
                    + "<prosody rate='" + ratePct + "' pitch='" + edgePitchPct() + "' volume='+0%'>"
                    + edgeXmlEscape(text)
                    + "</prosody></voice></speak>";
            edgeWsWriteText(os, ssml);

            java.io.FileOutputStream fos = new java.io.FileOutputStream(out);
            boolean gotAudio = false;
            long deadline = System.currentTimeMillis() + 12000;
            while (System.currentTimeMillis() < deadline) {
                int[] hd = edgeWsReadHeader(is);
                if (hd == null) break;
                int opcode = hd[0];
                int len = hd[1];
                byte[] payload = new byte[len];
                int off = 0;
                while (off < len) {
                    int n = is.read(payload, off, len - off);
                    if (n < 0) { off = -1; break; }
                    off += n;
                }
                if (off < len) break;
                if (opcode == 8) break;
                if (opcode == 2 && len > 2) {
                    int hl = ((payload[0] & 0xff) << 8) | (payload[1] & 0xff);
                    String headers = new String(payload, 2, hl, "UTF-8");
                    if (headers.contains("Path:turn.end")) break;
                    if (headers.contains("Path:audio")) {
                        fos.write(payload, 2 + hl, len - 2 - hl);
                        gotAudio = true;
                    }
                }
            }
            fos.flush();
            fos.close();
            return gotAudio && out.exists() && out.length() > 400;
        } catch (Throwable e) {
            try { if (out != null) out.delete(); } catch (Throwable ignored) {}
            return false;
        } finally {
            try { if (sock != null) sock.close(); } catch (Throwable ignored) {}
        }
    }

    /**
     * v2.70.0 Edge 合成重试：首次失败（GEC 5 分钟窗口临界 / 网络抖动）后立即重试一次，
     * 显著提高真机上拿到神经语音的概率，仍失败才走 百度 / 有道 兜底。
     */
    private boolean edgeTtsToFileRetry(String text, String voice, String ratePct, File out) {
        if (System.currentTimeMillis() < sEdgeBlockUntil) return false;
        boolean ok = edgeTtsToFile(text, voice, ratePct, out);
        if (!ok) {
            try { Thread.sleep(200); } catch (Throwable ignored) {}
            try { if (out != null) out.delete(); } catch (Throwable ignored) {}
            ok = edgeTtsToFile(text, voice, ratePct, out);
        }
        if (ok) {
            sEdgeFail = 0;
        } else {
            sEdgeFail++;
            if (sEdgeFail >= 3) sEdgeBlockUntil = System.currentTimeMillis() + 10L * 60 * 1000;
        }
        return ok;
    }

    /** 网络真人配音 URL（百度翻译 TTS，per 指定音色：0 度小娇女声 / 3 度逍遥 / 4 度丫丫） */    private String zhNetUrl(String text) {
        try {
            return "https://fanyi.baidu.com/gettts?lan=zh&text=" + URLEncoder.encode(text, "UTF-8")
                    + "&spd=3&per=" + mCfgZhVoice + "&source=web";
        } catch (Throwable e) {
            return null;
        }
    }

    /** 有道中文网络发音（Edge / 百度都失败时的第三级在线兜底） */
    private String youdaoZhUrl(String text) {
        try {
            return "https://dict.youdao.com/dictvoice?audio=" + URLEncoder.encode(text, "UTF-8") + "&le=zh";
        } catch (Throwable e) {
            return null;
        }
    }

    /* ===== v2.78.0 在线流式播放 =====
       旧版每播一个词就把 en_xx.mp3 / zh_xx.mp3 落到 cacheDir，整库 3598 词 ≈ 150~200MB。
       现在联网时直接用 MediaPlayer 播 URL，本地不落任何文件；离线时才读本地离线包。
       只有「导出 MP3」这种用户显式要文件的动作才继续写盘。 */
    private static final String PREF_MISC = "gaokao_misc";
    private static final String KEY_CACHE_PURGED = "album_cache_purged_v278";

    private void purgeLegacyAlbumCacheOnce() {
        try {
            android.content.SharedPreferences sp = getSharedPreferences(PREF_MISC, MODE_PRIVATE);
            if (sp.getBoolean(KEY_CACHE_PURGED, false)) return;
            if (mAlbumCacheDir != null) {
                File[] fs = mAlbumCacheDir.listFiles();
                if (fs != null) for (File f : fs) { try { f.delete(); } catch (Throwable ignored) {} }
            }
            sp.edit().putBoolean(KEY_CACHE_PURGED, true).apply();
        } catch (Throwable ignored) {}
    }

    /** 联网且用户没强制「手机语音」时才走流式 */
    private boolean streamMode() {
        try { return netAvailable() && !"system".equals(mCfgZhSource); } catch (Throwable e) { return false; }
    }

    /** 确保英文发音文件就绪（本地已有则秒返回；否则下载） */
    private boolean ensureEnAudio(AlbumWord w) {
        trimAlbumCacheIfNeeded();
        File enF = new File(mAlbumCacheDir, "en_" + w.key + ".mp3");
        if (enF.exists() && enF.length() > 200) return true;
        if (w.enUrl == null || w.enUrl.length() == 0) return false;
        return downloadToFileSync(w.enUrl, enF);
    }

    /** 确保中文发音文件就绪（v2.77.0：云端优先，本地包降级为离线/兜底） */
    private boolean ensureZhAudio(AlbumWord w) {
        if (w.zhText == null || w.zhText.length() == 0) return false;
        trimAlbumCacheIfNeeded();
        boolean online = netAvailable();
        boolean hasHd = zhHdFile(w.zhText) != null;
        // 断网：本地包直接命中，不做任何网络请求（否则每个词都要等 socket 超时）
        if (!online && hasHd) return true;
        String suf = zhSuffix();
        if (online && !"system".equals(mCfgZhSource)) {
            File edge = new File(mAlbumCacheDir, "zh_" + w.key + "_" + suf + ".mp3");
            if (edge.exists() && edge.length() > 400) return true;
            // v2.77.0 Edge 通道连续失败就整轮跳过：实测该接口已大量 403，
            // 每个词都重试会拖慢整库合成（每次一个 WebSocket 往返）
            if (sEdgeFails < 3 && edgeTtsToFileRetry(w.zhText, edgeVoiceName(), edgeRatePct(), edge)) {
                mZhEdgeOk++;
                return true;
            }
            if (sEdgeFails < 3) { sEdgeFails++; mZhFallback++; }
            File net = new File(mAlbumCacheDir, "zh_" + w.key + "_net.mp3");
            if (net.exists() && net.length() > 200) return true;
            if (zhNetUrl(w.zhText) != null && downloadToFileSync(zhNetUrl(w.zhText), net)) return true;
            File yd = new File(mAlbumCacheDir, "zh_" + w.key + "_yd.mp3");
            if (youdaoZhUrl(w.zhText) != null && downloadToFileSync(youdaoZhUrl(w.zhText), yd)) return true;
        }
        // 云端都不可用（或用户指定手机语音）→ 本地离线包兜底
        if (hasHd) return true;
        File sys = new File(mAlbumCacheDir, "zh_" + w.key + "_sys.wav");
        if (sys.exists() && sys.length() > 44) return true;
        return synthZhSync(w.zhText, sys);
    }

    /* ===== v2.77.0 听读缓存上限 =====
       每个词会在缓存目录留下 en_xx.mp3 / zh_xx.mp3 两个文件，整库播完 3598 词约 150~200MB，
       这是「软件占用越来越大」的主要原因（比 16MB 语音包严重得多）。
       这里设 40MB 上限，超出后按最后访问时间淘汰最旧的，播放中的词永远是最新的，不会被删。 */
    private static final long ALBUM_CACHE_MAX_BYTES = 40L * 1024L * 1024L;
    private static volatile long sLastTrimAt = 0;

    private void trimAlbumCacheIfNeeded() {
        long now = System.currentTimeMillis();
        if (now - sLastTrimAt < 30000L) return;
        sLastTrimAt = now;
        try {
            if (mAlbumCacheDir == null) return;
            File[] fs = mAlbumCacheDir.listFiles();
            if (fs == null || fs.length == 0) return;
            long total = 0;
            for (File f : fs) { try { total += f.length(); } catch (Throwable ignored) {} }
            if (total <= ALBUM_CACHE_MAX_BYTES) return;
            java.util.Arrays.sort(fs, new java.util.Comparator<File>() {
                @Override public int compare(File a, File b) {
                    long x = a.lastModified(), y = b.lastModified();
                    return x < y ? -1 : (x > y ? 1 : 0);
                }
            });
            for (File f : fs) {
                if (total <= ALBUM_CACHE_MAX_BYTES) break;
                long len;
                try { len = f.length(); } catch (Throwable e) { continue; }
                try { if (f.delete()) total -= len; } catch (Throwable ignored) {}
            }
        } catch (Throwable ignored) {}
    }

    /** 当前是否有可用网络（离线时避免每个词都等 socket 超时） */
    private boolean netAvailable() {
        try {
            android.net.ConnectivityManager cm = (android.net.ConnectivityManager)
                    getSystemService(android.content.Context.CONNECTIVITY_SERVICE);
            android.net.NetworkInfo ni = cm.getActiveNetworkInfo();
            return ni != null && ni.isConnected();
        } catch (Throwable e) { return true; }
    }

    /** 把已就绪的中文音频追加到输出流：先试当前发音源，再试另一种 */
    private boolean appendZhAudio(java.io.RandomAccessFile out, AlbumWord w) {
        // v2.77.0 顺序与 ensureZhAudio 保持一致：云端 64kbps 配音优先，
        // 16kbps 的离线包只在云端都没产物时才参与拼接，避免导出又回到闷音
        String suf = zhSuffix();
        File edge = new File(mAlbumCacheDir, "zh_" + w.key + "_" + suf + ".mp3");
        if (edge.exists() && edge.length() > 400 && appendAudioPcm(out, edge)) return true;
        File net = new File(mAlbumCacheDir, "zh_" + w.key + "_net.mp3");
        if (net.exists() && net.length() > 200 && appendAudioPcm(out, net)) return true;
        File anyNet = new File(mAlbumCacheDir, "zh_" + w.key + "_net0.mp3");
        if (anyNet.exists() && anyNet.length() > 200 && appendAudioPcm(out, anyNet)) return true;
        File yd = new File(mAlbumCacheDir, "zh_" + w.key + "_yd.mp3");
        if (yd.exists() && yd.length() > 200 && appendAudioPcm(out, yd)) return true;
        File hd = zhHdFile(w.zhText);
        if (hd != null && appendAudioPcm(out, hd)) return true;
        File sys = new File(mAlbumCacheDir, "zh_" + w.key + "_sys.wav");
        if (sys.exists() && sys.length() > 44 && appendWavPcm(out, sys)) return true;
        return false;
    }

    /** 为后续词并发预取音频（6 线程），把整库合成耗时从「串行下载」降到接近纯解码 */
    private void prefetchAhead(final ArrayList<AlbumWord> list, int from, int to) {
        if (list == null || list.isEmpty()) return;
        if (to > list.size()) to = list.size();
        if (from < 0) from = 0;
        if (to <= mPrefetchedUpto) return;           // 这段早就备好了
        if (from <= mPrefetchedUpto) from = mPrefetchedUpto + 1;
        if (from >= to) return;
        mPrefetchedUpto = to - 1;                    // 先占位，避免同一批被重复提交
        if (mPrefetchPool == null) {
            try {
                mPrefetchPool = java.util.concurrent.Executors.newFixedThreadPool(6);
            } catch (Throwable ignored) { mPrefetchedUpto = from - 1; return; }
        }
        for (int i = from; i < to && i < list.size(); i++) {
            final AlbumWord w = list.get(i);
            try {
                if (streamMode()) continue;   // v2.78.0 联网流式，无需预取落盘
                mPrefetchPool.submit(new Runnable() {
                    @Override public void run() {
                        try { ensureEnAudio(w); } catch (Throwable ignored) {}
                        try { ensureZhAudio(w); } catch (Throwable ignored) {}
                    }
                });
            } catch (Throwable ignored) {}
        }
    }

    /** 后台合成：按听读参数拼接「英文 × N遍 + 中文 × M遍 + 间隔」→ 单个 PCM/WAV 文件 */
    private void buildAlbumWav(final int gen, final ArrayList<AlbumWord> list, final File fin, final File idxF) {
        File tmp = new File(mAlbumWavDir, fin.getName() + ".tmp");
        java.io.RandomAccessFile raf = null;
        final long[] starts = new long[list.size()];
        try {
            raf = new java.io.RandomAccessFile(tmp, "rw");
            raf.setLength(0);
            raf.seek(44); // 先留 44 字节 WAV 头
            int n = list.size();
            prefetchAhead(list, 0, Math.min(n, 12)); // 先把前面的备好，第一词几乎立刻出声
            for (int i = 0; i < n; i++) {
                if (mBuildCancel || gen != mBuildGen) {
                    try { raf.close(); } catch (Throwable ignored) {}
                    try { tmp.delete(); } catch (Throwable ignored) {}
                    return;
                }
                AlbumWord w = list.get(i);
                prefetchAhead(list, i + 1, i + 9); // 持续向后预取
                starts[i] = currentOutMs(raf);
                // —— 依「朗读顺序」生成本词的音段 ——
                boolean enSilent = false;
                boolean zhSilent = false;
                for (int rep = 0; rep < mCfgEnRepeat; rep++) {
                    File enF = new File(mAlbumCacheDir, "en_" + w.key + ".mp3");
                    boolean ok = (enF.exists() && enF.length() > 200) || ensureEnAudio(w);
                    if (ok) ok = appendAudioPcm(raf, enF);
                    if (!ok) { enSilent = true; appendSilence(raf, 700); }
                    if (rep < mCfgEnRepeat - 1 && mCfgInnerGapMs > 0) appendSilence(raf, mCfgInnerGapMs);
                }
                if (!"en".equals(mCfgOrder) && mCfgZhRepeat > 0) {
                    if (mCfgInnerGapMs > 0 && !enSilent) appendSilence(raf, mCfgInnerGapMs);
                    for (int rep = 0; rep < mCfgZhRepeat; rep++) {
                        boolean ok = appendZhAudio(raf, w) || (ensureZhAudio(w) && appendZhAudio(raf, w));
                        if (!ok) { zhSilent = true; appendSilence(raf, 600); }
                        if (rep < mCfgZhRepeat - 1 && mCfgInnerGapMs > 0) appendSilence(raf, mCfgInnerGapMs);
                    }
                }
                if (enSilent && zhSilent) {
                    // 两端都取不到音频：说明该词发音资源缺失，留足答疑空白避免整段错位
                }
                // —— 词间间隔 ——
                appendSilence(raf, mCfgWordGapMs);
                final int done = i + 1;
                mHandler.post(new Runnable() {
                    @Override public void run() {
                        if (gen != mBuildGen) return;
                        emit("", "album_build:" + done + "/" + mAlbumTotal);
                    }
                });
            }
            writeWavHeader(raf);
            raf.close();
            raf = null;
            if (!fin.exists() || !tmp.renameTo(fin)) {
                // rename 失败（个别机型跨文件系统）→ 复制兜底
                java.io.FileInputStream in = new java.io.FileInputStream(tmp);
                java.io.FileOutputStream out = new java.io.FileOutputStream(fin);
                byte[] b = new byte[16384];
                int nn;
                while ((nn = in.read(b)) > 0) out.write(b, 0, nn);
                in.close();
                out.close();
                tmp.delete();
            }
            // 写词起始毫秒索引（重播 / 跳词用）
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < n; i++) {
                if (i > 0) sb.append(',');
                sb.append(starts[i]);
            }
            java.io.FileOutputStream fo = new java.io.FileOutputStream(idxF);
            fo.write(sb.toString().getBytes("UTF-8"));
            fo.close();
            // v2.70.0 中文发音源统计回传（界面提示神经语音占比）
            final int fEdge = mZhEdgeOk, fFb = mZhFallback;
            mHandler.post(new Runnable() {
                @Override public void run() { emit("", "album_zh_stats:" + fEdge + "/" + fFb); }
            });
            // v2.70.0 自动同步整库音频到手机音乐库（音乐 App 可见，像音乐软件一样同步）
            syncAlbumToMusic(fin);
            final File fout = fin;
            final long[] fStarts = starts;
            final ArrayList<AlbumWord> fWords = list;
            mHandler.post(new Runnable() {
                @Override public void run() {
                    if (gen != mBuildGen) return;
                    mFileStarts = fStarts;
                    mFileOut = fout;
                    if (mAlbumWords == fWords || mAlbumWords == null || mAlbumWords.isEmpty()) mAlbumWords = fWords;
                    if (!mAlbumMode) { emit("", "album_file_ready"); return; }
                    if (mFileMode) { playBuiltFile(fout); return; }
                    // 逐词模式正在响：无缝切到整库文件，从当前词所在偏移接续，听众几乎无感
                    // v2.74.0 修复：playBuiltFileAt 第二个参数是「毫秒」，旧代码直接传了词序号，
                    // 于是 57 号词被当成 57ms —— 整库一合成完就跳回文件开头重播，
                    // 用户听到「同一个词/同一段反复重播」，列表也永远停在第一个词。
                    int resumeIdx = Math.max(0, Math.min(fStarts.length - 1, mAlbumIndex));
                    int resumeMs = (int) Math.max(0, fStarts[resumeIdx]);
                    stopAlbumWord();
                    mFileMode = true;
                    playBuiltFileAt(fout, resumeMs);
                }
            });
        } catch (Throwable e) {
            Log.e(TAG, "buildAlbumWav failed", e);
            try { if (raf != null) raf.close(); } catch (Throwable ignored) {}
            try { tmp.delete(); } catch (Throwable ignored) {}
            mHandler.post(new Runnable() {
                @Override public void run() {
                    if (gen != mBuildGen) return;
                    if (mFileMode) {
                        mArtist = "\u5408\u6210\u5931\u8d25"; // 合成失败
                        updateNotification();
                        emit("", "album_build_fail");
                    } else {
                        emit("", "album_file_ready"); // 逐词模式照常在响，不让用户察觉失败
                    }
                }
            });
        }
    }

    /**
     * v2.70.0 整库音频自动同步到手机音乐库（像音乐软件一样，本机音乐 App / 车机 / 手表直接可见）：
     * API 29+ 走 MediaStore.Audio（Music/背群英，免权限）；低版本写公共 Music 目录后触发媒体扫描。
     * 同名文件已存在则跳过（避免每次重建都堆副本）；失败只记日志，不影响播放。
     */
    private void syncAlbumToMusic(File src) {
        try {
            if (src == null || !src.exists() || src.length() < 1000) return;
            String safeName = (mAlbumName == null ? "词库" : mAlbumName)
                    .replaceAll("[\\\\/:*?\"<>|\\s]+", "_");
            if (safeName.length() > 40) safeName = safeName.substring(0, 40);
            final String displayName = "背群英_" + safeName + "_听读.wav";
            if (Build.VERSION.SDK_INT >= 29) {
                android.net.Uri contentUri = MediaStore.Audio.Media.EXTERNAL_CONTENT_URI;
                // 查重：音乐库里已有同名文件则不再写
                android.database.Cursor c = null;
                try {
                    c = getContentResolver().query(contentUri, new String[]{MediaStore.Audio.Media._ID},
                            MediaStore.Audio.Media.DISPLAY_NAME + "=? AND " + MediaStore.Audio.Media.RELATIVE_PATH + "=?",
                            new String[]{displayName, Environment.DIRECTORY_MUSIC + "/背群英/"}, null);
                    if (c != null && c.moveToFirst()) return; // 已同步过
                } catch (Throwable ignored) {
                } finally {
                    try { if (c != null) c.close(); } catch (Throwable ignored) {}
                }
                android.content.ContentValues cv = new android.content.ContentValues();
                cv.put(MediaStore.Audio.Media.DISPLAY_NAME, displayName);
                cv.put(MediaStore.Audio.Media.MIME_TYPE, "audio/wav");
                cv.put(MediaStore.Audio.Media.RELATIVE_PATH, Environment.DIRECTORY_MUSIC + "/背群英");
                cv.put(MediaStore.Audio.Media.IS_PENDING, 1);
                android.net.Uri uri = getContentResolver().insert(contentUri, cv);
                if (uri != null) {
                    java.io.OutputStream os = getContentResolver().openOutputStream(uri);
                    java.io.FileInputStream in = new java.io.FileInputStream(src);
                    byte[] buf = new byte[16384];
                    int n;
                    while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
                    in.close();
                    os.flush();
                    os.close();
                    cv.clear();
                    cv.put(MediaStore.Audio.Media.IS_PENDING, 0);
                    getContentResolver().update(uri, cv, null, null);
                    emit("", "album_music_synced:音乐/背群英/" + displayName);
                    return;
                }
            } else {
                File dir = new File(Environment.getExternalStoragePublicDirectory(
                        Environment.DIRECTORY_MUSIC), "背群英");
                dir.mkdirs();
                File dst = new File(dir, displayName);
                if (dst.exists() && dst.length() == src.length()) return; // 已同步过
                java.io.FileInputStream in = new java.io.FileInputStream(src);
                java.io.FileOutputStream out = new java.io.FileOutputStream(dst);
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                in.close();
                out.close();
                try {
                    android.media.MediaScannerConnection.scanFile(this,
                            new String[]{dst.getAbsolutePath()}, new String[]{"audio/wav"}, null);
                } catch (Throwable ignored) {}
                emit("", "album_music_synced:音乐/背群英/" + displayName);
            }
        } catch (Throwable e) {
            Log.w(TAG, "syncAlbumToMusic failed: " + e.getMessage());
        }
    }

    /** 用单个 MediaPlayer 播放整库 WAV（MediaSession 拥有真实时长，可拖动进度） */
    private void playBuiltFile(final File f) {
        playBuiltFileAt(f, 0);
    }

    /** 从指定毫秒处起播整库 WAV（合成完成后从当前词无缝接续） */
    private void playBuiltFileAt(final File f, final int startMs) {
        releasePlayer();
        requestFocus();
        acquireWakeLock();
        try {
            mPlayer = new MediaPlayer();
            setAudioAttrs(mPlayer);
            mPlayer.setWakeMode(this, PowerManager.PARTIAL_WAKE_LOCK);
            mPlayer.setDataSource(f.getAbsolutePath());
            final int from = startMs > 0 ? startMs : 0;
            mPlayer.setOnPreparedListener(new MediaPlayer.OnPreparedListener() {
                @Override public void onPrepared(MediaPlayer mp) {
                    mHasPlayed = true;
                    mPaused = false;
                    mDuration = 0;
                    mRate = mAlbumRate; // v2.65.0：整库语速同步到通用字段，变速/暂停恢复一致
                    applyRate(); // 变速需 API 23+，低版本原速播放
                    try { mDuration = mp.getDuration(); } catch (Throwable ignored) {}
                    try { if (from > 0) mp.seekTo(from); } catch (Throwable ignored) {}
                    try { mp.start(); } catch (Throwable ignored) {}
                    mFileIndex = -1;
                    syncFileWordIndex(from);
                    try { int k = Math.max(0, mFileIndex); if (mAlbumWords != null && k < mAlbumWords.size()) { AlbumWord aw = mAlbumWords.get(k); mTitle = aw.word; mArtist = shortMeaning(aw.meaning); } } catch (Throwable ignored) {}
                    mAlbum = mAlbumName;
                    emit("", "album_index:" + Math.max(0, mFileIndex));
                    emit("", "album_file_ready");
                    updateNotification();
                    updateSessionState(PlaybackState.STATE_PLAYING);
                }
            });
            mPlayer.setOnCompletionListener(new MediaPlayer.OnCompletionListener() {
                @Override public void onCompletion(MediaPlayer mp) {
                    if (mFileLoop && mFileOut != null && mFileOut.exists()) {
                        try { mp.seekTo(0); mp.start(); } catch (Throwable ignored) {}
                        updateSessionState(PlaybackState.STATE_PLAYING);
                    } else {
                        finishAlbumFile();
                    }
                }
            });
            mPlayer.setOnErrorListener(new MediaPlayer.OnErrorListener() {
                @Override public boolean onError(MediaPlayer mp, int what, int extra) {
                    Log.e(TAG, "album wav error what=" + what + " extra=" + extra);
                    emit("", "album_end"); // 通知 JS 复位（可回退逐词模式）
                    finishAlbumFile();
                    return true;
                }
            });
            mPlayer.prepareAsync();
        } catch (Throwable e) {
            Log.e(TAG, "playBuiltFile failed", e);
            emit("", "album_end");
        }
    }

    private void finishAlbumFile() {
        mPaused = true;
        releasePlayer();
        updateSessionState(PlaybackState.STATE_PAUSED);
        updateNotification();
        emit("", "album_end");
    }

    /** 跳到第 idx 个词（按词起始毫秒真实 seek） */
    private void seekFileToWord(int idx) {
        if (!mFileMode || mFileStarts == null || mAlbumWords == null || mAlbumWords.isEmpty()) return;
        if (idx < 0) idx = 0;
        if (idx >= mAlbumWords.size()) idx = mAlbumWords.size() - 1;
        if (mPlayer == null || !mHasPlayed) return;
        int ms = (int) mFileStarts[idx];
        seekInternal(ms);
        syncFileWordIndex(ms);
    }

    /** 按播放位置推算当前词；序号变化时更新通知并回传 JS */
    private void syncFileWordIndex(int posMs) {
        if (!mFileMode || mFileStarts == null || mAlbumWords == null || mAlbumWords.isEmpty()) return;
        int n = Math.min(mAlbumWords.size(), mFileStarts.length);
        int idx = 0;
        for (int i = 0; i < n; i++) {
            if (posMs >= mFileStarts[i]) idx = i;
            else break;
        }
        if (idx != mFileIndex) {
            mFileIndex = idx;
            mAlbumIndex = idx;
            try { AlbumWord aw = mAlbumWords.get(idx); mTitle = aw.word; mArtist = shortMeaning(aw.meaning); } catch (Throwable ignored) {}
            mAlbum = mAlbumName;
            updateNotification();
            updateSessionState(mPaused ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING);
            emit("", "album_index:" + idx);
        }
    }

    /** 同步等待 TTS 把中文合成到 wav（6 秒超时兜底，结果由 latch 收口） */
    private boolean synthZhSync(String text, File wav) {
        if (!mTtsReady || mTts == null || text == null || text.length() == 0) return false;
        try { if (wav.exists()) wav.delete(); } catch (Throwable ignored) {}
        String utt = "fs_" + wav.getName();
        java.util.concurrent.CountDownLatch latch = new java.util.concurrent.CountDownLatch(1);
        synchronized (mSynthLatches) { mSynthLatches.put(utt, latch); }
        boolean ok = false;
        try {
            // synthesizeToFile(CharSequence, Bundle, File, String)：API 21+ 重载
            mTts.synthesizeToFile(text, null, wav, utt);
            latch.await(6, java.util.concurrent.TimeUnit.SECONDS);
            ok = wav.exists() && wav.length() > 44;
        } catch (Throwable e) {
            ok = false;
        } finally {
            synchronized (mSynthLatches) { mSynthLatches.remove(utt); }
        }
        return ok;
    }

    private void releaseSynthLatch(String id) {
        if (id == null) return;
        java.util.concurrent.CountDownLatch l;
        synchronized (mSynthLatches) { l = mSynthLatches.remove(id); }
        if (l != null) l.countDown();
    }

    /** 同步下载（构建线程内用） */
    private boolean downloadToFileSync(String url, File target) {
        if (url == null || url.length() == 0) return false;
        try {
            URL u = new URL(url);
            HttpURLConnection c = (HttpURLConnection) u.openConnection();
            c.setConnectTimeout(15000);
            c.setReadTimeout(20000);
            c.setRequestProperty("User-Agent", "Mozilla/5.0");
            c.connect();
            InputStream in = new BufferedInputStream(c.getInputStream());
            FileOutputStream out = new FileOutputStream(target);
            byte[] buf = new byte[8192];
            int nn;
            while ((nn = in.read(buf)) > 0) out.write(buf, 0, nn);
            out.close();
            in.close();
            c.disconnect();
            return target.exists() && target.length() > 200;
        } catch (Throwable e) {
            try { if (target != null && target.exists()) target.delete(); } catch (Throwable ignored) {}
            return false;
        }
    }

    /** 任意音频文件（mp3/m4a/aac…）解码为 PCM，按 16kHz 单声道重采样后追加写出 */
    private boolean appendAudioPcm(java.io.RandomAccessFile out, File src) {
        android.media.MediaExtractor ex = new android.media.MediaExtractor();
        android.media.MediaCodec dec = null;
        try {
            ex.setDataSource(src.getAbsolutePath());
            int ti = -1;
            for (int t = 0; t < ex.getTrackCount(); t++) {
                android.media.MediaFormat tf = ex.getTrackFormat(t);
                String mime = tf.getString(android.media.MediaFormat.KEY_MIME);
                if (mime != null && mime.startsWith("audio/")) { ti = t; break; }
            }
            if (ti < 0) return false;
            ex.selectTrack(ti);
            android.media.MediaFormat f = ex.getTrackFormat(ti);
            String mime = f.getString(android.media.MediaFormat.KEY_MIME);
            int sr = f.containsKey(android.media.MediaFormat.KEY_SAMPLE_RATE)
                    ? f.getInteger(android.media.MediaFormat.KEY_SAMPLE_RATE) : 44100;
            int ch = f.containsKey(android.media.MediaFormat.KEY_CHANNEL_COUNT)
                    ? f.getInteger(android.media.MediaFormat.KEY_CHANNEL_COUNT) : 1;
            dec = android.media.MediaCodec.createDecoderByType(mime);
            dec.configure(f, null, null, 0);
            dec.start();
            android.media.MediaCodec.BufferInfo info = new android.media.MediaCodec.BufferInfo();
            boolean eos = false;
            int guard = 0;
            while (!eos && guard++ < 20000 && !mBuildCancel) {
                int ib = dec.dequeueInputBuffer(10000);
                if (ib >= 0) {
                    java.nio.ByteBuffer bb = dec.getInputBuffer(ib);
                    int sz = (bb != null) ? ex.readSampleData(bb, 0) : -1;
                    if (sz < 0) {
                        dec.queueInputBuffer(ib, 0, 0, 0, android.media.MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                    } else {
                        dec.queueInputBuffer(ib, 0, sz, ex.getSampleTime(), 0);
                        ex.advance();
                    }
                }
                int ob = dec.dequeueOutputBuffer(info, 10000);
                if (ob >= 0) {
                    if (info.size > 1) {
                        java.nio.ByteBuffer pcm = dec.getOutputBuffer(ob);
                        if (pcm != null) {
                            byte[] bytes = new byte[info.size];
                            pcm.position(info.offset);
                            pcm.limit(Math.min(info.offset + info.size, pcm.capacity()));
                            pcm.get(bytes);
                            int cnt = bytes.length / 2;
                            short[] s = new short[cnt];
                            for (int k = 0; k < cnt; k++) {
                                s[k] = (short) ((bytes[2 * k] & 0xff) | (bytes[2 * k + 1] << 8));
                            }
                            appendResampled(out, s, sr, ch);
                        }
                    }
                    boolean end = (info.flags & android.media.MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                    dec.releaseOutputBuffer(ob, false);
                    if (end) eos = true;
                } else if (ob == android.media.MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    android.media.MediaFormat of = dec.getOutputFormat();
                    if (of.containsKey(android.media.MediaFormat.KEY_SAMPLE_RATE))
                        sr = of.getInteger(android.media.MediaFormat.KEY_SAMPLE_RATE);
                    if (of.containsKey(android.media.MediaFormat.KEY_CHANNEL_COUNT))
                        ch = of.getInteger(android.media.MediaFormat.KEY_CHANNEL_COUNT);
                }
            }
            return true;
        } catch (Throwable e) {
            return false;
        } finally {
            try { if (dec != null) { dec.stop(); dec.release(); } } catch (Throwable ignored) {}
            try { ex.release(); } catch (Throwable ignored) {}
        }
    }

    /** 解析 TTS 合成的 WAV（PCM）并按 16kHz 单声道追加 */
    private boolean appendWavPcm(java.io.RandomAccessFile out, File wav) {
        try {
            long flen = wav.length();
            if (flen < 44 || flen > 64L * 1024 * 1024) return false;
            // v2.98.0 内存优化：整库合成时本方法会被每个词调用。
            // 旧实现一次性 new byte[(int)flen] 把整个 WAV 读进堆（单文件上限 64MB），
            // 紧接着又建 short[]，低端机在后台合成整库时容易触发 GC 抖动 / OOM。
            // 新实现只流式解析头部（最多读 4KB），再分块读取 data 区填充 short[]，
            // 语义完全等价，峰值堆占用从「整文件大小」降到「采样 short[] + 4KB」。
            java.io.RandomAccessFile raf = new java.io.RandomAccessFile(wav, "r");
            int headLen = (int) Math.min(flen, 65536L); // 64KB 头：覆盖带 LIST/fact 扩展块的 WAV
            byte[] head = new byte[headLen];
            raf.readFully(head);
            int sr = 0, ch = 1, bits = 16, dataOff = -1, dataLen = 0;
            int p = 12; // 跳过 RIFF 头
            while (p + 8 <= headLen) {
                String id = new String(head, p, 4, "ASCII");
                int sz = (head[p + 4] & 0xff) | ((head[p + 5] & 0xff) << 8)
                        | ((head[p + 6] & 0xff) << 16) | ((head[p + 7] & 0xff) << 24);
                if (id.equals("fmt ") && p + 8 + 16 <= headLen) {
                    int q = p + 8;
                    ch = (head[q + 2] & 0xff) | ((head[q + 3] & 0xff) << 8);
                    sr = (head[q + 4] & 0xff) | ((head[q + 5] & 0xff) << 8)
                            | ((head[q + 6] & 0xff) << 16) | ((head[q + 7] & 0xff) << 24);
                    bits = (head[q + 14] & 0xff) | ((head[q + 15] & 0xff) << 8);
                } else if (id.equals("data")) {
                    dataOff = p + 8;
                    dataLen = sz;
                }
                p += 8 + sz + (sz & 1);
            }
            if (dataOff < 0 || sr <= 0 || bits != 16 || dataLen <= 0) { raf.close(); return false; }
            long available = flen - dataOff;
            if (available <= 0) { raf.close(); return false; }
            dataLen = (int) Math.min(dataLen, available);
            int cnt = dataLen / 2;
            if (cnt <= 0) { raf.close(); return false; }
            short[] s = new short[cnt];
            raf.seek(dataOff);
            byte[] chunk = new byte[8192];
            int writtenShorts = 0, nn;
            while (writtenShorts < cnt && (nn = raf.read(chunk, 0, Math.min(chunk.length, (cnt - writtenShorts) * 2))) > 0) {
                int pairs = nn / 2;
                for (int k = 0; k < pairs; k++) {
                    int o = 2 * k;
                    s[writtenShorts + k] = (short) ((chunk[o] & 0xff) | ((chunk[o + 1] & 0xff) << 8));
                }
                writtenShorts += pairs;
            }
            raf.close();
            if (writtenShorts < cnt) return false;
            appendResampled(out, s, sr, ch);
            return true;
        } catch (Throwable e) {
            return false;
        }
    }

    /** 立体声折叠 + 线性插值重采样到 OUT_SR，然后追加 */
    private void appendResampled(java.io.RandomAccessFile out, short[] in, int sr, int ch) {
        try {
            short[] mono;
            if (ch >= 2 && in.length >= 2) {
                int n = in.length / 2;
                mono = new short[n];
                for (int i = 0; i < n; i++) {
                    mono[i] = (short) (((in[2 * i] & 0xffff) + (in[2 * i + 1] & 0xffff)) >> 1);
                }
            } else {
                mono = in;
            }
            if (mono == null || mono.length == 0) return;
            short[] r;
            if (sr == OUT_SR) {
                r = mono;
            } else {
                int on = (int) (((long) mono.length * OUT_SR) / sr);
                if (on < 1) return;
                r = new short[on];
                for (int i = 0; i < on; i++) {
                    double srcPos = (double) i * sr / OUT_SR;
                    int i0 = (int) srcPos;
                    if (i0 >= mono.length) i0 = mono.length - 1;
                    int i1 = Math.min(i0 + 1, mono.length - 1);
                    double fr = srcPos - i0;
                    r[i] = (short) Math.round(mono[i0] * (1 - fr) + mono[i1] * fr);
                }
            }
            appendShortsLe(out, r);
        } catch (Throwable ignored) {}
    }

    private void appendShortsLe(java.io.RandomAccessFile out, short[] s) {
        try {
            byte[] b = new byte[s.length * 2];
            for (int i = 0; i < s.length; i++) {
                b[2 * i] = (byte) (s[i] & 0xff);
                b[2 * i + 1] = (byte) ((s[i] >> 8) & 0xff);
            }
            out.write(b);
        } catch (Throwable ignored) {}
    }

    private void appendSilence(java.io.RandomAccessFile out, int ms) {
        int samples = ms * (OUT_SR / 1000);
        if (samples <= 0) return;
        appendShortsLe(out, new short[samples]); // 默认全 0
    }

    private int currentOutMs(java.io.RandomAccessFile raf) {
        try {
            return (int) Math.max(0, (raf.length() - 44) / OUT_BYTES_PER_MS);
        } catch (Throwable e) {
            return 0;
        }
    }

    /** 回写 44 字节标准 WAV 头（PCM 16bit 单声道 OUT_SR） */
    private void writeWavHeader(java.io.RandomAccessFile raf) throws Throwable {
        long dataLen = raf.length() - 44;
        byte[] h = new byte[44];
        h[0] = 'R'; h[1] = 'I'; h[2] = 'F'; h[3] = 'F';
        putIntLe(h, 4, (int) (36 + dataLen));
        h[8] = 'W'; h[9] = 'A'; h[10] = 'V'; h[11] = 'E';
        h[12] = 'f'; h[13] = 'm'; h[14] = 't'; h[15] = ' ';
        putIntLe(h, 16, 16);
        h[20] = 1; h[21] = 0;  // PCM
        h[22] = 1; h[23] = 0;  // 单声道
        putIntLe(h, 24, OUT_SR);
        putIntLe(h, 28, OUT_SR * 2);
        h[32] = 2; h[33] = 0;  // block align
        h[34] = 16; h[35] = 0; // 16bit
        h[36] = 'd'; h[37] = 'a'; h[38] = 't'; h[39] = 'a';
        putIntLe(h, 40, (int) dataLen);
        raf.seek(0);
        raf.write(h);
    }

    private void putIntLe(byte[] b, int off, int v) {
        b[off] = (byte) (v & 0xff);
        b[off + 1] = (byte) ((v >> 8) & 0xff);
        b[off + 2] = (byte) ((v >> 16) & 0xff);
        b[off + 3] = (byte) ((v >> 24) & 0xff);
    }

    private String sha1(String v) {
        try {
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-1");
            byte[] d = md.digest(v.getBytes("UTF-8"));
            StringBuilder sb = new StringBuilder();
            for (byte b : d) sb.append(String.format("%02x", b));
            return sb.toString();
        } catch (Throwable e) {
            return "k" + Math.abs(v.hashCode());
        }
    }

    private boolean loadFileStarts(File idxF, int n) {
        try {
            byte[] b = new byte[(int) idxF.length()];
            java.io.FileInputStream fis = new java.io.FileInputStream(idxF);
            int got = 0, nn;
            while (got < b.length && (nn = fis.read(b, got, b.length - got)) > 0) got += nn;
            fis.close();
            String[] parts = new String(b, 0, got, "UTF-8").split(",");
            if (parts.length < n) return false;
            long[] st = new long[n];
            for (int i = 0; i < n; i++) st[i] = Long.parseLong(parts[i].trim());
            mFileStarts = st;
            return true;
        } catch (Throwable e) {
            return false;
        }
    }
}
