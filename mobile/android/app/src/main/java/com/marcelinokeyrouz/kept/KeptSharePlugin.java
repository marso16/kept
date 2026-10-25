package com.marcelinokeyrouz.kept;

import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.OpenableColumns;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * "Share to Kept" from other apps: text, links, photos and files. Shared
 * files are copied into the app's private cache, then handed to the web app
 * (src/share.ts), which lets the person pick a chat.
 */
@CapacitorPlugin(name = "KeptShare")
public class KeptSharePlugin extends Plugin {
    /** Matches the server's limits (MAX_ATTACHMENTS_PER_MESSAGE, MAX_ATTACHMENT_BYTES). */
    private static final int MAX_FILES = 10;
    private static final long MAX_BYTES = 25L * 1024 * 1024;

    private final ExecutorService copier = Executors.newSingleThreadExecutor();
    /** A share that arrived before the web app asked for it. */
    private JSObject pending;

    @Override
    public void load() {
        Intent intent = getActivity().getIntent();
        if (isShare(intent)) read(intent);
        else clearCache();
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        if (isShare(intent)) read(intent);
    }

    private static boolean isShare(Intent intent) {
        if (intent == null) return false;
        String action = intent.getAction();
        return Intent.ACTION_SEND.equals(action) || Intent.ACTION_SEND_MULTIPLE.equals(action);
    }

    /** The share that opened the app, once. */
    @PluginMethod
    public void takePending(PluginCall call) {
        JSObject result = new JSObject();
        result.put("share", pending);
        pending = null;
        call.resolve(result);
    }

    private void read(Intent intent) {
        String text = intent.getStringExtra(Intent.EXTRA_TEXT);
        String subject = intent.getStringExtra(Intent.EXTRA_SUBJECT);
        List<Uri> uris = streams(intent);
        // Handled once: rotating the phone or reopening must not share again.
        intent.setAction(null);
        copier.execute(() -> {
            clearCache();
            JSArray files = new JSArray();
            int skipped = 0;
            for (Uri uri : uris) {
                if (files.length() >= MAX_FILES) {
                    skipped++;
                    continue;
                }
                JSObject file = copy(uri);
                if (file == null) skipped++;
                else files.put(file);
            }
            JSObject share = new JSObject();
            // A page shared from a browser often comes as a title plus its link.
            String body = text == null ? "" : text;
            if (subject != null && !subject.isEmpty() && !body.contains(subject)) {
                body = body.isEmpty() ? subject : subject + "\n" + body;
            }
            share.put("text", body);
            share.put("files", files);
            share.put("skipped", skipped);
            pending = share;
            notifyListeners("share", share, false);
        });
    }

    @SuppressWarnings("deprecation")
    private static List<Uri> streams(Intent intent) {
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())) {
            ArrayList<Uri> many = Build.VERSION.SDK_INT >= 33
                ? intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri.class)
                : intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (many != null) uris.addAll(many);
        } else {
            Uri one = Build.VERSION.SDK_INT >= 33
                ? intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class)
                : intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (one != null) uris.add(one);
        }
        return uris;
    }

    /** Copies one shared item into the cache; null if it cannot be read or is too large. */
    private JSObject copy(Uri uri) {
        ContentResolver resolver = getContext().getContentResolver();
        String name = "file";
        long size = -1;
        try (Cursor cursor = resolver.query(uri, null, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int n = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                int s = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (n >= 0 && !cursor.isNull(n)) name = cursor.getString(n);
                if (s >= 0 && !cursor.isNull(s)) size = cursor.getLong(s);
            }
        } catch (Exception ignored) {
            // Some apps share without details; the name stays "file".
        }
        if (size > MAX_BYTES) return null;
        String mime = resolver.getType(uri);
        // No folders in the name, so the copy stays inside the share folder.
        String safe = name.replaceAll("[/\\\\\\u0000]", "_");
        File dir = shareDir();
        File out = new File(dir, System.nanoTime() + "-" + safe);
        long written = 0;
        try (InputStream in = resolver.openInputStream(uri); OutputStream os = new FileOutputStream(out)) {
            if (in == null) return null;
            byte[] buffer = new byte[64 * 1024];
            int read;
            while ((read = in.read(buffer)) != -1) {
                written += read;
                if (written > MAX_BYTES) {
                    os.close();
                    //noinspection ResultOfMethodCallIgnored
                    out.delete();
                    return null;
                }
                os.write(buffer, 0, read);
            }
        } catch (Exception e) {
            //noinspection ResultOfMethodCallIgnored
            out.delete();
            return null;
        }
        JSObject file = new JSObject();
        file.put("path", "file://" + out.getAbsolutePath());
        file.put("name", name);
        file.put("mime", mime == null ? "application/octet-stream" : mime);
        file.put("size", written);
        return file;
    }

    private File shareDir() {
        File dir = new File(getContext().getCacheDir(), "shared");
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
        return dir;
    }

    /** Earlier shares are no longer needed once uploaded or abandoned. */
    private void clearCache() {
        File[] old = shareDir().listFiles();
        if (old == null) return;
        for (File f : old) {
            //noinspection ResultOfMethodCallIgnored
            f.delete();
        }
    }
}
