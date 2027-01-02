package com.gaokao.vocab;

import android.content.Context;
import android.content.Intent;

import androidx.test.core.app.ApplicationProvider;

import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowLooper;

import java.io.File;
import java.io.FileOutputStream;

/**
 * v4.0.1 本地 JVM 冒烟测试：复现用户「点击播放直接闪退」。
 * 在 Robolectric 中真实执行 PlayerService.onCreate / onStartCommand(ACTION_ALBUM_FILE)
 * → startForegroundCompat → ensureCast(WordCast/ExoPlayer/MediaSession)
 * → startWordCast → wordWavFor → addMediaItem → prepare/play 全链路，
 * 任何一处抛出异常都会让本测试失败（等价于真机闪退）。
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class PlayPathSmokeTest {

    private static File writeAlbumJson(Context ctx) throws Exception {
        StringBuilder sb = new StringBuilder();
        sb.append("{\"album\":\"高考词汇\",\"rate\":1.0,\"loop\":\"list\",")
          .append("\"enRepeat\":1,\"zhRepeat\":1,\"order\":\"en-zh\",")
          .append("\"innerGapMs\":300,\"wordGapMs\":500,")
          .append("\"zhSource\":\"auto\",\"zhVoice\":0,\"index\":0,\"words\":[")
          .append("{\"word\":\"hello\",\"meaning\":\"你好\",\"enUrl\":\"\",\"zhText\":\"你好\"},")
          .append("{\"word\":\"world\",\"meaning\":\"世界\",\"enUrl\":\"\",\"zhText\":\"世界\"}]}");
        File f = new File(ctx.getCacheDir(), "album_req.json");
        FileOutputStream fos = new FileOutputStream(f);
        fos.write(sb.toString().getBytes("UTF-8"));
        fos.close();
        return f;
    }

    /** v4.0.1：损坏的队列 JSON / 不存在的文件路径 → 必须不崩溃（错误上报而不是闪退） */
    @Test
    public void badAlbumInput_doesNotCrash() throws Exception {
        Context ctx = ApplicationProvider.getApplicationContext();
        PlayerService svc = Robolectric.setupService(PlayerService.class);

        // 损坏 JSON
        File bad = new File(ctx.getCacheDir(), "album_req_bad.json");
        FileOutputStream fos = new FileOutputStream(bad);
        fos.write("{\"album\":\"x\",\"words\":[{\"word\":123".getBytes("UTF-8"));
        fos.close();
        Intent it1 = new Intent(ctx, PlayerService.class);
        it1.setAction(PlayerService.ACTION_ALBUM_FILE);
        it1.putExtra(PlayerService.EXTRA_ALBUM_PATH, bad.getAbsolutePath());
        svc.onStartCommand(it1, 0, 1);
        for (int i = 0; i < 8; i++) { ShadowLooper.idleMainLooper(200); Thread.sleep(30); }

        // 不存在的路径
        Intent it2 = new Intent(ctx, PlayerService.class);
        it2.setAction(PlayerService.ACTION_ALBUM_FILE);
        it2.putExtra(PlayerService.EXTRA_ALBUM_PATH, new File(ctx.getCacheDir(), "no_such.json").getAbsolutePath());
        svc.onStartCommand(it2, 0, 2);
        for (int i = 0; i < 8; i++) { ShadowLooper.idleMainLooper(200); Thread.sleep(30); }

        // 空 words 的合法 JSON
        File empty = new File(ctx.getCacheDir(), "album_req_empty.json");
        FileOutputStream fos2 = new FileOutputStream(empty);
        fos2.write("{\"album\":\"x\",\"words\":[]}".getBytes("UTF-8"));
        fos2.close();
        Intent it3 = new Intent(ctx, PlayerService.class);
        it3.setAction(PlayerService.ACTION_ALBUM_FILE);
        it3.putExtra(PlayerService.EXTRA_ALBUM_PATH, empty.getAbsolutePath());
        svc.onStartCommand(it3, 0, 3);
        for (int i = 0; i < 8; i++) { ShadowLooper.idleMainLooper(200); Thread.sleep(30); }
    }

    /** v4.0.1：null intent（START_STICKY 重建）→ 必须不崩溃 */
    @Test
    public void nullIntent_rebuild_doesNotCrash() throws Exception {
        Robolectric.setupService(PlayerService.class);
        // Robolectric 无法直接传 null intent 给 onStartCommand，用不含 action 的 intent 模拟异常输入
        Context ctx = ApplicationProvider.getApplicationContext();
        PlayerService svc = Robolectric.setupService(PlayerService.class);
        Intent it = new Intent(ctx, PlayerService.class); // 无 action
        svc.onStartCommand(it, 0, 1);
        for (int i = 0; i < 10; i++) { ShadowLooper.idleMainLooper(200); Thread.sleep(30); }
    }

    /** 整库播放（v4.0.0 主路径）：必须不崩溃 */
    @Test
    public void playAlbumFile_doesNotCrash() throws Exception {
        Context ctx = ApplicationProvider.getApplicationContext();
        File f = writeAlbumJson(ctx);

        PlayerService svc = Robolectric.setupService(PlayerService.class);

        Intent it = new Intent(ctx, PlayerService.class);
        it.setAction(PlayerService.ACTION_ALBUM_FILE);
        it.putExtra(PlayerService.EXTRA_ALBUM_PATH, f.getAbsolutePath());
        svc.onStartCommand(it, 0, 1);

        // 等效「点击播放后的数秒」：让生成线程 / 主线程回调 / 播放器状态机跑起来
        for (int i = 0; i < 60; i++) {
            ShadowLooper.idleMainLooper(200);
            Thread.sleep(50);
        }
    }

    /** 通知与前台服务路径：必须不崩溃 */
    @Test
    public void startForegroundAndNotification_doesNotCrash() throws Exception {
        Context ctx = ApplicationProvider.getApplicationContext();
        File f = writeAlbumJson(ctx);

        PlayerService svc = Robolectric.setupService(PlayerService.class);

        Intent it = new Intent(ctx, PlayerService.class);
        it.setAction(PlayerService.ACTION_ALBUM);
        it.putExtra(PlayerService.EXTRA_ALBUM_PATH, f.getAbsolutePath());
        svc.onStartCommand(it, 0, 1);
        for (int i = 0; i < 30; i++) {
            ShadowLooper.idleMainLooper(200);
            Thread.sleep(50);
        }
    }

    /** 停止 / 暂停 / 恢复 / 上一句下一句：必须不崩溃 */
    @Test
    public void mediaControls_doNotCrash() throws Exception {
        Context ctx = ApplicationProvider.getApplicationContext();
        File f = writeAlbumJson(ctx);

        PlayerService svc = Robolectric.setupService(PlayerService.class);
        Intent it = new Intent(ctx, PlayerService.class);
        it.setAction(PlayerService.ACTION_ALBUM_FILE);
        it.putExtra(PlayerService.EXTRA_ALBUM_PATH, f.getAbsolutePath());
        svc.onStartCommand(it, 0, 1);
        for (int i = 0; i < 20; i++) { ShadowLooper.idleMainLooper(200); Thread.sleep(50); }

        String[] actions = {PlayerService.ACTION_PAUSE, PlayerService.ACTION_RESUME,
                PlayerService.ACTION_STOP};
        int startId = 2;
        for (String a : actions) {
            Intent c = new Intent(ctx, PlayerService.class);
            c.setAction(a);
            svc.onStartCommand(c, 0, startId++);
            for (int i = 0; i < 10; i++) { ShadowLooper.idleMainLooper(200); Thread.sleep(30); }
        }
        // 再启动一轮（停止后重新播放）
        svc.onStartCommand(it, 0, startId);
        for (int i = 0; i < 20; i++) { ShadowLooper.idleMainLooper(200); Thread.sleep(50); }
    }
}
