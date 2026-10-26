package com.marcelinokeyrouz.kept;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowManager;
import android.widget.TextView;
import java.lang.ref.WeakReference;
import java.util.Locale;

/** The ringing screen: who is calling, Accept and Decline. Shows over the lock screen. */
public class IncomingCallActivity extends Activity {
    /** The chat palette, in the same order as PALETTE in format.ts, so a caller gets the same colour. */
    private static final String[] COLOURS = { "#C9502F", "#1F7A80", "#3F7A57", "#9A6A12", "#A4553A", "#5E6B3A", "#A0485C", "#4D6876" };

    private static WeakReference<IncomingCallActivity> showing = new WeakReference<>(null);
    private String callId;

    /** Closes the ringing screen for `callId` (or any, when null). */
    static void close(String callId) {
        IncomingCallActivity activity = showing.get();
        if (activity == null) return;
        if (callId != null && !callId.equals(activity.callId)) return;
        activity.runOnUiThread(activity::finish);
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        } else {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
        }
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        setContentView(R.layout.activity_incoming_call);

        Intent intent = getIntent();
        callId = intent.getStringExtra(CallRinger.EXTRA_CALL);
        String from = intent.getStringExtra(CallRinger.EXTRA_FROM);
        if (from == null || from.isEmpty()) from = "Someone";
        boolean video = intent.getBooleanExtra(CallRinger.EXTRA_VIDEO, false);
        String url = intent.getStringExtra(KeptMessagingService.EXTRA_URL);
        String secret = intent.getStringExtra(CallRinger.EXTRA_SECRET);
        showing = new WeakReference<>(this);

        TextView avatar = findViewById(R.id.call_avatar);
        avatar.setText(from.substring(0, from.offsetByCodePoints(0, 1)).toUpperCase(Locale.ROOT));
        avatar.setBackgroundTintList(ColorStateList.valueOf(Color.parseColor(colourFor(from))));
        ((TextView) findViewById(R.id.call_name)).setText(from);
        ((TextView) findViewById(R.id.call_kind)).setText(video ? "Incoming video call" : "Incoming voice call");

        final String name = from;
        findViewById(R.id.call_accept).setOnClickListener(v -> {
            CallRinger.stop(this, callId);
            // A locked phone asks to unlock first; then Kept opens in the call.
            Intent answer = CallRinger.answerIntent(this, callId, video, url);
            KeyguardManager keyguard = getSystemService(KeyguardManager.class);
            if (Build.VERSION.SDK_INT >= 26 && keyguard != null && keyguard.isKeyguardLocked()) {
                keyguard.requestDismissKeyguard(this, new KeyguardManager.KeyguardDismissCallback() {
                    @Override
                    public void onDismissSucceeded() {
                        startActivity(answer);
                        finish();
                    }
                });
            } else {
                startActivity(answer);
                finish();
            }
        });
        findViewById(R.id.call_decline).setOnClickListener(v -> {
            CallRinger.stop(this, callId);
            CallActionReceiver.decline(callId, secret, () -> {});
            finish();
        });
        findViewById(R.id.call_decline).setContentDescription("Decline the call from " + name);
    }

    @Override
    protected void onDestroy() {
        if (showing.get() == this) showing = new WeakReference<>(null);
        super.onDestroy();
    }

    static String colourFor(String name) {
        long h = 0;
        String lower = name.toLowerCase(Locale.ROOT);
        for (int i = 0; i < lower.length(); ) {
            int cp = lower.codePointAt(i);
            h = (h * 31 + cp) & 0xFFFFFFFFL;
            i += Character.charCount(cp);
        }
        return COLOURS[(int) (h % COLOURS.length)];
    }
}
