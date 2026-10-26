package com.marcelinokeyrouz.kept;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/** Decline, from the ringing notification, without opening Kept. */
public class CallActionReceiver extends BroadcastReceiver {
    static final String ACTION_DECLINE = "com.marcelinokeyrouz.kept.DECLINE_CALL";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (!ACTION_DECLINE.equals(intent.getAction())) return;
        String callId = intent.getStringExtra(CallRinger.EXTRA_CALL);
        CallRinger.stop(context, callId);
        PendingResult pending = goAsync();
        decline(callId, intent.getStringExtra(CallRinger.EXTRA_SECRET), pending::finish);
    }

    /** Tells the server the call is declined, on a background thread, then runs `done`. */
    static void decline(String callId, String secret, Runnable done) {
        post("/api/calls/decline", callId, secret, done);
    }

    /** Posts the call id and its secret to `path` on a background thread, then runs `done`. */
    static void post(String path, String callId, String secret, Runnable done) {
        new Thread(() -> {
            try {
                if (callId != null && secret != null) {
                    HttpURLConnection http = (HttpURLConnection) new URL(KeptPush.SERVER + path).openConnection();
                    http.setRequestMethod("POST");
                    http.setConnectTimeout(8000);
                    http.setReadTimeout(8000);
                    http.setDoOutput(true);
                    http.setRequestProperty("Content-Type", "application/json");
                    byte[] body = new JSONObject().put("call_id", callId).put("secret", secret).toString().getBytes(StandardCharsets.UTF_8);
                    try (OutputStream out = http.getOutputStream()) {
                        out.write(body);
                    }
                    http.getResponseCode();
                    http.disconnect();
                }
            } catch (Exception ignored) {
                // Offline: the call stops ringing on the caller's side after a while anyway.
            } finally {
                done.run();
            }
        }).start();
    }
}
