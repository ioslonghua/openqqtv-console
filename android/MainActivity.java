package zgcwkj.openqqtv;

import android.app.Activity;
import android.content.ComponentName;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.KeyEvent;
import android.view.View;
import android.widget.Button;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 云视听极光 · 远程唤起客户端
 * 原版：本地判断后拉起 com.ktcp.video
 * 远控版：注册到管理台 → 周期心跳 → 拉取云端指令 → 执行 → 回执
 */
public class MainActivity extends Activity {

    // ====== 与后端一致的接入配置 ======
    private static final String SERVER = "http://192.168.1.100:8686"; // TODO: 改成你的管理台地址
    private static final String DEVICE_KEY = "01e49b43ac17a26bccbfd30c";      // TODO: 改成服务端 db.json 里的 deviceKey
    private static final String DEVICE_ID = "tv-livingroom";                  // TODO: 每台盒子唯一，如 tv-bedroom

    private static final String TARGET_PKG = "com.ktcp.video";
    private static final String TARGET_ACT = "com.ktcp.video.activity.OpenJumpActivity";

    private final Handler ui = new Handler(Looper.getMainLooper());
    private final ExecutorService pool = Executors.newSingleThreadExecutor();
    private volatile boolean running = true;
    private TextView status;
    private int hbSeconds = 30;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);
        status = new TextView(this);
        status.setTextColor(0xFF8FA0C9);
        status.setTextSize(14);
        status.setPadding(24, 12, 24, 12);
        ((android.widget.LinearLayout) findViewById(R.id.root)).addView(status);
        Button btn = (Button) findViewById(R.id.openBtn);
        btn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { openApp(); }
        });
        setStatus("启动中…");
        pool.execute(new Runnable() {
            @Override public void run() {
                register();
                loop();
            }
        });
    }

    @Override
    protected void onDestroy() {
        running = false;
        pool.shutdownNow();
        super.onDestroy();
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK && event.getAction() == KeyEvent.ACTION_DOWN) {
            finish();
            System.exit(0);
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    /* ---------------- 与服务端交互 ---------------- */

    private void register() {
        try {
            JSONObject body = new JSONObject();
            body.put("deviceId", DEVICE_ID);
            body.put("name", android.os.Build.MODEL != null ? android.os.Build.MODEL : DEVICE_ID);
            body.put("model", android.os.Build.MODEL);
            body.put("brand", android.os.Build.BRAND);
            body.put("android", android.os.Build.VERSION.RELEASE);
            body.put("sdk", android.os.Build.VERSION.SDK_INT);
            body.put("appVersion", "2.0");
            body.put("apps", new JSONArray().put(TARGET_PKG));
            JSONObject resp = post("/api/devices/register", body);
            if (resp != null && resp.optBoolean("ok")) {
                hbSeconds = resp.optJSONObject("config") != null
                        ? resp.optJSONObject("config").optInt("heartbeatSeconds", 30) : 30;
                say("注册成功，心跳 " + hbSeconds + "s");
            } else {
                say("注册失败：" + (resp == null ? "网络不可达" : resp.optString("error")));
            }
        } catch (Exception e) {
            say("注册异常：" + e.getMessage());
        }
    }

    private void loop() {
        while (running) {
            poll();
            try { Thread.sleep(Math.max(5, hbSeconds) * 1000L); } catch (InterruptedException e) { return; }
        }
    }

    private void poll() {
        try {
            // 心跳
            JSONObject hb = new JSONObject();
            hb.put("deviceId", DEVICE_ID);
            post("/api/devices/heartbeat", hb);
            // 拉取指令
            java.net.HttpURLConnection c = open("/api/devices/" + DEVICE_ID + "/poll", "GET");
            if (c == null) return;
            JSONObject resp = read(c);
            if (resp == null || !resp.optBoolean("ok")) return;
            JSONArray cmds = resp.optJSONArray("commands");
            if (cmds != null) {
                for (int i = 0; i < cmds.length(); i++) {
                    final JSONObject cmd = cmds.getJSONObject(i);
                    final String id = cmd.optString("id");
                    final String type = cmd.optString("type");
                    ui.post(new Runnable() { @Override public void run() { exec(id, type); } });
                }
            }
            JSONObject cfg = resp.optJSONObject("config");
            if (cfg != null) {
                int h = cfg.optInt("heartbeatSeconds", hbSeconds);
                if (h != hbSeconds) { hbSeconds = h; say("心跳已调整为 " + h + "s"); }
            }
        } catch (Exception ignored) { }
    }

    /** 在 UI 线程执行指令（startActivity 必须在主线程） */
    private void exec(String cmdId, String type) {
        boolean ok;
        String msg;
        if ("OPEN".equals(type)) {
            ok = openApp();
            msg = ok ? "launch intent" : "getLaunchIntentForPackage=null";
        } else if ("OPEN_ACTIVITY".equals(type)) {
            ok = forceActivity();
            msg = ok ? "component activity" : "resolveActivity=null";
        } else if ("STOP".equals(type)) {
            ok = stopTarget();
            msg = ok ? "force stopped" : "no activity to stop";
        } else { // PING 或未知类型：只回执
            ok = true;
            msg = "pong";
        }
        final String cid = cmdId, fmsg = msg;
        final boolean fok = ok;
        pool.execute(new Runnable() {
            @Override public void run() { ack(cid, fok, fmsg); }
        });
        if (("OPEN".equals(type) || "OPEN_ACTIVITY".equals(type)) && fok) {
            finish(); // 与原版一致：拉起成功即自杀
            System.exit(0);
        }
    }

    private void ack(String id, boolean success, String message) {
        try {
            JSONObject b = new JSONObject();
            b.put("success", success);
            b.put("message", message);
            post("/api/commands/" + id + "/ack", b);
        } catch (Exception ignored) { }
    }

    /* ---------------- 打开目标应用 ---------------- */

    private boolean openApp() {
        try {
            Intent i = getPackageManager().getLaunchIntentForPackage(TARGET_PKG);
            if (i == null) return false;
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
            return true;
        } catch (Exception e) { return false; }
    }

    private boolean forceActivity() {
        try {
            Intent i = new Intent();
            i.setComponent(new ComponentName(TARGET_PKG, TARGET_ACT));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            if (i.resolveActivity(getPackageManager()) == null) return false;
            startActivity(i);
            return true;
        } catch (Exception e) { return false; }
    }

    private boolean stopTarget() {
        try {
            android.app.ActivityManager am = (android.app.ActivityManager) getSystemService(ACTIVITY_SERVICE);
            if (am == null) return false;
            // 需系统级权限，普通应用多半失败，保留尝试并回执真实结果
            am.restartPackage(TARGET_PKG);
            return true;
        } catch (Exception e) { return false; }
    }

    /* ---------------- HTTP 基础 ---------------- */

    private HttpURLConnection open(String path, String method) throws Exception {
        URL u = new URL(SERVER + path);
        HttpURLConnection c = (HttpURLConnection) u.openConnection();
        c.setConnectTimeout(5000);
        c.setReadTimeout(5000);
        c.setRequestMethod(method);
        c.setRequestProperty("x-device-key", DEVICE_KEY);
        c.setRequestProperty("content-type", "application/json");
        return c;
    }

    private JSONObject post(String path, JSONObject body) {
        try {
            HttpURLConnection c = open(path, "POST");
            c.setDoOutput(true);
            OutputStream os = c.getOutputStream();
            os.write(body.toString().getBytes("UTF-8"));
            os.close();
            return read(c);
        } catch (Exception e) { return null; }
    }

    private JSONObject read(HttpURLConnection c) {
        try {
            int code = c.getResponseCode();
            BufferedReader r = new BufferedReader(new InputStreamReader(
                    code >= 400 ? c.getErrorStream() : c.getInputStream(), "UTF-8"));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = r.readLine()) != null) sb.append(line);
            r.close();
            return new JSONObject(sb.toString());
        } catch (Exception e) { return null; }
    }

    private void say(final String s) {
        ui.post(new Runnable() { @Override public void run() {
            status.setText(s + "  ·  " + DEVICE_ID);
        }});
        android.util.Log.i("OpenQQTV", s);
    }
}
