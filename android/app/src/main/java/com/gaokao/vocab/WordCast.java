package com.gaokao.vocab;

import android.app.PendingIntent;
import android.content.Context;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;

import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.session.MediaSession;

import java.io.File;
import java.util.ArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * v4.0.0 听读「曲目化」播放内核（音乐 App 架构）。
 *
 * 设计目标：让系统把听读识别为真正的音乐播放，而不是「偶发性的短音频」。
 *  - 每个单词 = 播放列表里的一首「歌」：title = 单词，artist = 释义，album = 词库名；
 *  - 引擎为 ExoPlayer，持续不断地输出 PCM（词内 + 词间静音都算连续音频流），
 *    外部不再出现「MediaPlayer 反复 release/create」造成的静音断点；
 *  - 会话为 Media3「androidx.media3.session.MediaSession」，PlaybackState / Metadata /
 *    队列 / 倍速全部由 ExoPlayer 的实时状态自动生成，控制中心、锁屏、蓝牙、
 *    耳机线控、车机、Wear OS 走的是系统标准通路；
 *  - 单词音频按需生成（后台单线程顺序生产 + 命中缓存秒回），生成完成即追加到
 *    播放列表尾部，因此起播不需要等待整库合成。
 */
public final class WordCast {

    /** 与 PlayerService 的合成层解耦：引擎只认「给我第 idx 个词的 WAV 文件」。 */
    public interface Sink {
        /** 阻塞生成第 idx 个词的 WAV（英文 + 中文 + 间隔），失败返回 null */
        File buildWordWav(int idx);
        /** 是否已请求中止（停止播放 / 切队列） */
        boolean cancelled();
        /** 当前曲目切换（idx 为绝对词索引） */
        void onWordIndex(int idx, String word, String meaning);
        /** 状态：0 停止 / 1 播放 / 2 暂停 / 3 播完 */
        void onState(int state);
        /** 倍速发生变化（含系统控制中心 / 车机 / 耳机改速），回传真实倍速 */
        void onSpeed(float speed);
    }

    private final Sink mSink;
    private final ExoPlayer mPlayer;
    private final MediaSession mSession;
    private final Handler mMain = new Handler(Looper.getMainLooper());
    private final ArrayList<Integer> mLoaded = new ArrayList<Integer>();
    private final ExecutorService mGenExec;
    private ArrayList<PlayerService.AlbumWord> mWords;
    private String mAlbum = "";
    private Uri mArtUri = null;
    private int mBase = 0;
    private boolean mLoop = true;
    private volatile boolean mActive = false;
    private volatile int mGen = 0;
    private volatile boolean mWaitingNext = false;
    private int mLastState = -1;
    private float mLastSpeed = -1f;
    private boolean mReleased = false;

    public WordCast(Context ctx, Sink sink, PendingIntent sessionActivity) {
        mSink = sink;
        mPlayer = new ExoPlayer.Builder(ctx).build();
        try {
            mPlayer.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(C.USAGE_MEDIA)
                    .setContentType(C.AUDIO_CONTENT_TYPE_SPEECH)
                    .build(), false);
            mPlayer.setHandleAudioBecomingNoisy(true);
        } catch (Throwable ignored) {
        }
        mPlayer.addListener(new Player.Listener() {
            @Override
            public void onMediaItemTransition(MediaItem mediaItem, int reason) {
                int idx = currentWordIndex();
                if (idx >= 0 && mWords != null && idx < mWords.size()) {
                    PlayerService.AlbumWord w = mWords.get(idx);
                    mSink.onWordIndex(idx, w.word, w.meaning);
                }
                notifyState();
            }

            @Override
            public void onPlaybackStateChanged(int playbackState) {
                if (playbackState == Player.STATE_ENDED) {
                    int total = (mWords == null) ? 0 : mWords.size();
                    if (mLoaded.size() < total) {
                        // 播放列表已播完，但后面还有词正在生成：等下一首就绪后继续
                        mWaitingNext = true;
                    } else if (mLoop && total > 0) {
                        // v4.0.0：全部词条已在播放列表里 → 交给 ExoPlayer 循环模式，
                        // 秒回第一首，不再清空重建整条队列
                        try {
                            mPlayer.setRepeatMode(Player.REPEAT_MODE_ALL);
                            mPlayer.seekTo(0, 0);
                            mPlayer.setPlayWhenReady(true);
                        } catch (Throwable ignored) {
                        }
                    } else {
                        mActive = false;
                        mSink.onState(3);
                    }
                }
                if (playbackState != Player.STATE_ENDED) notifyState();
            }

            @Override
            public void onPlaybackParametersChanged(androidx.media3.common.PlaybackParameters params) {
                try {
                    float sp = params.speed;
                    if (Math.abs(sp - mLastSpeed) < 0.005f) return;
                    mLastSpeed = sp;
                    mSink.onSpeed(sp);
                } catch (Throwable ignored) {
                }
            }

            @Override
            public void onIsPlayingChanged(boolean isPlaying) {
                notifyState();
            }

            @Override
            public void onPlayerError(PlaybackException error) {
                // 某个词的文件异常：直接跳过，绝不让整条播放链断掉
                try {
                    if (mPlayer.getMediaItemCount() > 0) {
                        mPlayer.seekToNextMediaItem();
                        mPlayer.setPlayWhenReady(true);
                    }
                } catch (Throwable ignored) {
                }
                notifyState();
            }
        });
        MediaSession.Builder sb = new MediaSession.Builder(ctx, mPlayer)
                .setId("GaokaoListen");
        if (sessionActivity != null) sb.setSessionActivity(sessionActivity);
        mSession = sb.build();
        mGenExec = Executors.newSingleThreadExecutor();
    }

    public boolean isActive() {
        return mActive;
    }

    public Object platformToken() {
        try {
            return mSession.getPlatformToken();
        } catch (Throwable e) {
            return null;
        }
    }

    public void setArtworkUri(Uri uri) {
        mArtUri = uri;
    }

    public int position() {
        try {
            long p = mPlayer.getCurrentPosition();
            return p > 0 ? (int) p : 0;
        } catch (Throwable e) {
            return 0;
        }
    }

    public int duration() {
        try {
            long d = mPlayer.getDuration();
            if (d <= 0 || d == C.TIME_UNSET) return 0;
            return (int) d;
        } catch (Throwable e) {
            return 0;
        }
    }

    private int currentWordIndex() {
        try {
            int pi = mPlayer.getCurrentMediaItemIndex();
            if (pi < 0 || pi >= mLoaded.size()) return -1;
            return mLoaded.get(pi);
        } catch (Throwable e) {
            return -1;
        }
    }

    private void notifyState() {
        int st;
        try {
            int ps = mPlayer.getPlaybackState();
            if (ps == Player.STATE_IDLE) st = 0;
            else if (ps == Player.STATE_ENDED) {
                // 播放到队尾：可能是「后面还有词在生成」，也可能是真播完（已由 onState(3) 上报）
                return;
            }
            else if (ps == Player.STATE_BUFFERING) st = mPlayer.getPlayWhenReady() ? 1 : 2;
            else st = mPlayer.isPlaying() ? 1 : 2;
        } catch (Throwable e) {
            return;
        }
        if (st == mLastState) return;
        mLastState = st;
        mSink.onState(st);
    }

    /** 开始一整条队列（逐词曲目化）。startIdx 为绝对词索引。 */
    public void start(ArrayList<PlayerService.AlbumWord> words, int startIdx,
                      String album, boolean loop, float speed) {
        if (mReleased || words == null || words.isEmpty()) return;
        mWords = words;
        mAlbum = album == null ? "" : album;
        mLoop = loop;
        mGen++;
        final int gen = mGen;
        int s = Math.max(0, Math.min(words.size() - 1, startIdx));
        mBase = s;
        mActive = true;
        mWaitingNext = false;
        mLastState = -1;
        final float sp = Math.max(0.5f, Math.min(2.5f, speed <= 0 ? 1f : speed));
        mMain.post(new Runnable() {
            @Override public void run() {
                if (gen != mGen) return;
                mLoaded.clear();
                try {
                    mPlayer.setRepeatMode(Player.REPEAT_MODE_OFF);
                    mPlayer.clearMediaItems();
                    mPlayer.setPlaybackSpeed(sp);
                    mPlayer.setPlayWhenReady(true);
                } catch (Throwable ignored) {
                }
                scheduleLoad(gen);
            }
        });
    }

    /** 后台顺序生产单词音频，并逐首追加到播放列表（追加在主线程完成） */
    private void scheduleLoad(final int gen) {
        if (mGenExec.isShutdown()) return;
        try {
            mGenExec.execute(new Runnable() {
                @Override public void run() {
                    int cursor;
                    synchronized (WordCast.this) {
                        cursor = mBase;
                    }
                    while (true) {
                        if (gen != mGen || !mActive || mReleased) return;
                        if (mWords == null || cursor >= mWords.size()) {
                            mMain.post(new Runnable() {
                                @Override public void run() {
                                    if (gen != mGen || !mActive || mReleased) return;
                                    if (!mWaitingNext) return;
                                    // 词条已全部尝试生成完，且仍在等待下一首 → 收尾：循环回到开头或宣告播完
                                    mWaitingNext = false;
                                    if (mLoop && !mLoaded.isEmpty()) {
                                        try {
                                            mPlayer.setRepeatMode(Player.REPEAT_MODE_ALL);
                                            mPlayer.seekTo(0, 0);
                                            mPlayer.setPlayWhenReady(true);
                                        } catch (Throwable ignored) {}
                                    } else {
                                        mActive = false;
                                        mSink.onState(3);
                                    }
                                }
                            });
                            return;
                        }
                        if (mSink.cancelled()) return;
                        File f = null;
                        try {
                            f = mSink.buildWordWav(cursor);
                        } catch (Throwable ignored) {
                        }
                        final int idx = cursor;
                        final File file = f;
                        final CountDownLatch gate = new CountDownLatch(1);
                        mMain.post(new Runnable() {
                            @Override public void run() {
                                try {
                                    if (gen == mGen && mActive) addItemNow(idx, file);
                                } finally {
                                    gate.countDown();
                                }
                            }
                        });
                        try {
                            gate.await();
                        } catch (InterruptedException e) {
                            return;
                        }
                        cursor++;
                    }
                }
            });
        } catch (Throwable ignored) {
        }
    }

    private void addItemNow(int idx, File file) {
        if (file == null || !file.exists() || file.length() < 100) return;
        PlayerService.AlbumWord w = mWords.get(idx);
        try {
            MediaMetadata.Builder mb = new MediaMetadata.Builder()
                    .setTitle(w.word == null ? "" : w.word)
                    .setArtist(w.meaning == null ? "" : w.meaning)
                    .setAlbumTitle(mAlbum);
            if (mArtUri != null) mb.setArtworkUri(mArtUri);
            MediaItem item = new MediaItem.Builder()
                    .setMediaId("word:" + idx)
                    .setUri(Uri.fromFile(file))
                    .setMediaMetadata(mb.build())
                    .build();
            boolean first = mLoaded.isEmpty();
            mLoaded.add(idx);
            mPlayer.addMediaItem(item);
            if (first) {
                mPlayer.prepare();
                mPlayer.seekTo(0, 0);
                mPlayer.play();
            } else if (mWaitingNext) {
                mWaitingNext = false;
                mPlayer.seekTo(mPlayer.getMediaItemCount() - 1, 0);
                mPlayer.play();
            }
        } catch (Throwable ignored) {
        }
    }

    private void restartFrom(int idx) {
        if (mReleased || mWords == null || mWords.isEmpty()) return;
        int s = Math.max(0, Math.min(mWords.size() - 1, idx));
        mGen++;
        final int gen = mGen;
        mBase = s;
        mWaitingNext = false;
        mMain.post(new Runnable() {
            @Override public void run() {
                if (gen != mGen) return;
                mLoaded.clear();
                try {
                    mPlayer.setRepeatMode(Player.REPEAT_MODE_OFF);
                    mPlayer.clearMediaItems();
                    mPlayer.setPlayWhenReady(true);
                } catch (Throwable ignored) {
                }
                scheduleLoad(gen);
            }
        });
    }

    public void pause() {
        try { mPlayer.setPlayWhenReady(false); } catch (Throwable ignored) {}
    }

    public void resume() {
        try {
            if (mPlayer.getPlaybackState() == Player.STATE_IDLE) mPlayer.prepare();
            mPlayer.setPlayWhenReady(true);
        } catch (Throwable ignored) {
        }
    }

    /** 在当前词内部跳转（毫秒） */
    public void seekInWord(int ms) {
        try {
            mPlayer.seekTo(Math.max(0, ms));
        } catch (Throwable ignored) {
        }
    }

    public void setSpeed(float rate) {
        try {
            mPlayer.setPlaybackSpeed(Math.max(0.5f, Math.min(2.5f, rate)));
        } catch (Throwable ignored) {
        }
    }

    /** 上一首 / 下一首（绝对索引步进，未加载则重建窗口） */
    public void skip(int delta) {
        if (!mActive || mWords == null || mWords.isEmpty()) return;
        int cur = currentWordIndex();
        if (cur < 0) cur = mBase;
        int target = cur + delta;
        if (target < 0) target = mLoop ? mWords.size() - 1 : 0;
        if (target >= mWords.size()) target = mLoop ? 0 : mWords.size() - 1;
        jumpTo(target);
    }

    public void jumpTo(int idx) {
        if (!mActive || mWords == null || idx < 0 || idx >= mWords.size()) return;
        try {
            int pi = idx - mBase;
            if (pi >= 0 && pi < mLoaded.size()) {
                mPlayer.seekTo(pi, 0);
                mPlayer.setPlayWhenReady(true);
                return;
            }
        } catch (Throwable ignored) {
        }
        restartFrom(idx);
    }

    public void stop() {
        mActive = false;
        mGen++;
        mWaitingNext = false;
        mMain.post(new Runnable() {
            @Override public void run() {
                try {
                    mPlayer.stop();
                    mPlayer.clearMediaItems();
                } catch (Throwable ignored) {
                }
                mLoaded.clear();
            }
        });
    }

    public void release() {
        mReleased = true;
        mActive = false;
        mGen++;
        try { mGenExec.shutdownNow(); } catch (Throwable ignored) {}
        try { mSession.release(); } catch (Throwable ignored) {}
        try { mPlayer.release(); } catch (Throwable ignored) {}
    }
}
