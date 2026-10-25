package com.marcelinokeyrouz.kept;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;
import java.security.SecureRandom;

/** This device's notification key, kept in the app's private storage. */
final class KeptPush {
    /** Kept's server, for the few calls Android makes itself (declining a call). */
    static final String SERVER = "https://kept.marcelinokeyrouz.com";
    private static final String PREFS = "kept_push";
    private static final String KEY = "key";

    private KeptPush() {}

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** The 32-byte key the server encrypts this device's notifications with; made once. */
    static byte[] key(Context context) {
        String stored = prefs(context).getString(KEY, null);
        if (stored != null) return decode(stored);
        byte[] key = new byte[32];
        new SecureRandom().nextBytes(key);
        prefs(context).edit().putString(KEY, encode(key)).apply();
        return key;
    }

    /** The key if one exists, without making one (null otherwise). */
    static byte[] existingKey(Context context) {
        String stored = prefs(context).getString(KEY, null);
        return stored == null ? null : decode(stored);
    }

    /** Turning notifications off forgets the key, so old ones cannot be read. */
    static void forget(Context context) {
        prefs(context).edit().clear().apply();
    }

    static String encode(byte[] bytes) {
        return Base64.encodeToString(bytes, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
    }

    static byte[] decode(String text) {
        return Base64.decode(text, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
    }
}
