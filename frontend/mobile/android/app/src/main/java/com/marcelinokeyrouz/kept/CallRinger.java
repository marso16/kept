package com.marcelinokeyrouz.kept;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;
import androidx.core.content.ContextCompat;
import org.json.JSONObject;

/**
 * An incoming call: a ringing notification with Accept and Decline that
 * opens full screen on a locked phone, using the phone's ringtone. It stops
 * when the call ends elsewhere (a "call_end" notice from the server).
 */
final class CallRinger {
    static final String CHANNEL_CALLS = "calls";
    static final String EXTRA_CALL = "kept_call";
    static final String EXTRA_VIDEO = "kept_video";
    static final String EXTRA_FROM = "kept_from";
    static final String EXTRA_SECRET = "kept_secret";
    private static final String TAG = "call";
    private static final int ID = 1;
    /** Longest a call rings here, in case the server's end notice never arrives. */
    private static final long RING_LIMIT_MS = 60_000;

    /** The call ringing now, if any. */
    private static String ringing;

    private CallRinger() {}

    static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager.getNotificationChannel(CHANNEL_CALLS) != null) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL_CALLS, "Calls", NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("Incoming voice and video calls");
        channel.setSound(
            RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
            new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build());
        channel.enableVibration(true);
        channel.setVibrationPattern(new long[] { 0, 800, 600, 800, 600 });
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        manager.createNotificationChannel(channel);
    }

    /** Android 14 and later ask the person before an app may take over the screen. */
    static boolean canUseFullScreen(Context context) {
        if (Build.VERSION.SDK_INT < 34) return true;
        return context.getSystemService(NotificationManager.class).canUseFullScreenIntent();
    }

    static void ring(Context context, JSONObject call) {
        if (Build.VERSION.SDK_INT >= 33
            && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        String callId = call.optString("call_id");
        String from = call.optString("from", "Someone");
        boolean video = call.optBoolean("video");
        String url = call.optString("url", "/");
        String secret = call.optString("secret");
        if (callId.isEmpty()) return;
        ensureChannel(context);
        ringing = callId;

        int code = callId.hashCode();
        Intent screen = new Intent(context, IncomingCallActivity.class)
            .putExtra(EXTRA_CALL, callId)
            .putExtra(EXTRA_FROM, from)
            .putExtra(EXTRA_VIDEO, video)
            .putExtra(EXTRA_SECRET, secret)
            .putExtra(KeptMessagingService.EXTRA_URL, url)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_USER_ACTION);
        PendingIntent full = PendingIntent.getActivity(
            context, code, screen, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        PendingIntent answer = PendingIntent.getActivity(
            context, code + 1, answerIntent(context, callId, video, url), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent declineIntent = new Intent(context, CallActionReceiver.class)
            .setAction(CallActionReceiver.ACTION_DECLINE)
            .putExtra(EXTRA_CALL, callId)
            .putExtra(EXTRA_SECRET, secret);
        PendingIntent decline = PendingIntent.getBroadcast(
            context, code + 2, declineIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Person caller = new Person.Builder().setName(from).setImportant(true).build();
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_CALLS)
            .setSmallIcon(R.drawable.ic_stat_kept)
            .setColor(0xFF2E9D5B)
            .setContentTitle(from)
            .setContentText(video ? "Incoming video call" : "Incoming voice call")
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(false)
            .setTimeoutAfter(RING_LIMIT_MS)
            .setContentIntent(full)
            .setFullScreenIntent(full, true)
            .setStyle(NotificationCompat.CallStyle.forIncomingCall(caller, decline, answer).setIsVideo(video));
        Notification notification = builder.build();
        // Keep ringing until answered, declined or ended.
        notification.flags |= Notification.FLAG_INSISTENT;
        NotificationManagerCompat.from(context).notify(TAG, ID, notification);
        // The caller now sees "Ringing" instead of "Calling".
        CallActionReceiver.post("/api/calls/ringing", callId, secret, () -> {});
    }

    /** Opens Kept and answers there. */
    static Intent answerIntent(Context context, String callId, boolean video, String url) {
        return new Intent(context, MainActivity.class)
            .putExtra(EXTRA_CALL, callId)
            .putExtra(EXTRA_VIDEO, video)
            .putExtra(KeptMessagingService.EXTRA_URL, url)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
    }

    /** Stops ringing for `callId` (or whatever rings, when null). */
    static void stop(Context context, String callId) {
        if (callId != null && ringing != null && !callId.equals(ringing)) return;
        ringing = null;
        NotificationManagerCompat.from(context).cancel(TAG, ID);
        IncomingCallActivity.close(callId);
    }
}
