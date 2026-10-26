package com.marcelinokeyrouz.kept;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONObject;

/**
 * Receives notifications from Firebase. They arrive encrypted with this
 * device's key (see the server's fcm.rs); this decrypts and shows them.
 */
public class KeptMessagingService extends FirebaseMessagingService {
    static final String CHANNEL_MESSAGES = "messages";
    /** The address a tapped notification opens, such as "/?c=12". */
    static final String EXTRA_URL = "kept_url";

    @Override
    public void onMessageReceived(RemoteMessage message) {
        Map<String, String> data = message.getData();
        byte[] key = KeptPush.existingKey(this);
        if (key == null || !"1".equals(data.get("v"))) return;
        JSONObject note;
        try {
            note = new JSONObject(open(key, data.get("n"), data.get("c")));
        } catch (Exception e) {
            return; // Not for this key (for example from before signing in again).
        }
        String kind = note.optString("kind", "");
        if ("call_end".equals(kind)) {
            CallRinger.stop(this, note.optString("call_id", null));
            return;
        }
        // Kept on screen shows new messages and rings for calls itself, like the website.
        if (MainActivity.isVisible()) return;
        if ("call".equals(kind)) {
            CallRinger.ring(this, note);
            return;
        }
        show(this, note.optString("title", "Kept"), note.optString("body", ""), note.optString("tag", "kept"), note.optString("url", "/"));
    }

    @Override
    public void onNewToken(String token) {
        // The app registers the new token with the server the next time it opens.
    }

    private static String open(byte[] key, String nonce, String sealed) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, KeptPush.decode(nonce)));
        return new String(cipher.doFinal(KeptPush.decode(sealed)), StandardCharsets.UTF_8);
    }

    static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager.getNotificationChannel(CHANNEL_MESSAGES) != null) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL_MESSAGES, "Messages", NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("New messages, mentions and missed calls");
        manager.createNotificationChannel(channel);
    }

    /** One notification per tag (one per chat), replacing the last. */
    static void show(Context context, String title, String body, String tag, String url) {
        if (Build.VERSION.SDK_INT >= 33
            && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        ensureChannel(context);
        Intent open = new Intent(context, MainActivity.class)
            .putExtra(EXTRA_URL, url)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent tap = PendingIntent.getActivity(
            context, tag.hashCode(), open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_MESSAGES)
            .setSmallIcon(R.drawable.ic_stat_kept)
            .setColor(0xFFC9502F)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setAutoCancel(true)
            .setContentIntent(tap);
        NotificationManagerCompat.from(context).notify(tag, 0, builder.build());
    }
}
