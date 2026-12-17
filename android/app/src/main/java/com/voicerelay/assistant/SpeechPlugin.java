package com.voicerelay.assistant;

import android.Manifest;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.ArrayList;
import java.util.Locale;

/**
 * إضافة صوت أصلية لتطبيق أندرويد (Capacitor):
 * - listen: يحوّل الكلام العربي إلى نص عبر SpeechRecognizer ويرجع { text, error?, message? }
 * - stop: يوقف الاستماع الحالي
 * - speak: ينطق النص بالعربية عبر TextToSpeech
 * - stopSpeaking: يوقف النطق
 *
 * تُستدعى من app.js عبر window.Capacitor.Plugins.Speech
 */
@CapacitorPlugin(
    name = "Speech",
    permissions = {
        @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO })
    }
)
public class SpeechPlugin extends Plugin {

    private SpeechRecognizer recognizer;
    private PluginCall listenCall;
    private TextToSpeech tts;
    private boolean ttsReady = false;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    @Override
    public void load() {
        try {
            tts = new TextToSpeech(getContext(), status -> {
                if (status == TextToSpeech.SUCCESS && tts != null) {
                    ttsReady = true;
                    try {
                        tts.setLanguage(new Locale("ar", "SA"));
                    } catch (Exception ignored) {
                    }
                }
            });
        } catch (Exception ignored) {
        }
    }

    private JSObject errorResult(String code, String message) {
        JSObject result = new JSObject();
        result.put("text", "");
        result.put("error", code);
        result.put("message", message);
        return result;
    }

    @PluginMethod
    public void listen(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microphone", call, "onMicrophonePermission");
            return;
        }
        startListening(call);
    }

    @PermissionCallback
    private void onMicrophonePermission(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            startListening(call);
        } else {
            call.resolve(errorResult("not-allowed", "لم يُسمح باستخدام الميكروفون. اسمح بالوصول من إعدادات التطبيق."));
        }
    }

    private void startListening(PluginCall call) {
        if (!SpeechRecognizer.isRecognitionAvailable(getContext())) {
            call.resolve(errorResult("unavailable", "خدمة التعرّف على الصوت غير متاحة على هذا الجهاز."));
            return;
        }

        // إن كان هناك استماع سابق، أنهه
        if (listenCall != null) {
            PluginCall old = listenCall;
            listenCall = null;
            old.resolve(errorResult("aborted", ""));
        }
        listenCall = call;

        mainHandler.post(() -> {
            try {
                if (recognizer != null) {
                    recognizer.destroy();
                    recognizer = null;
                }
                recognizer = SpeechRecognizer.createSpeechRecognizer(getContext());
                recognizer.setRecognitionListener(new RecognitionListener() {
                    @Override
                    public void onReadyForSpeech(Bundle params) {}

                    @Override
                    public void onBeginningOfSpeech() {}

                    @Override
                    public void onRmsChanged(float rmsdB) {}

                    @Override
                    public void onBufferReceived(byte[] buffer) {}

                    @Override
                    public void onEndOfSpeech() {}

                    @Override
                    public void onPartialResults(Bundle partialResults) {}

                    @Override
                    public void onEvent(int eventType, Bundle params) {}

                    @Override
                    public void onError(int error) {
                        PluginCall pending = listenCall;
                        listenCall = null;
                        if (pending == null) return;

                        String code = "error";
                        String message = "تعذّر التعرّف على الصوت. حاول مرة أخرى.";
                        if (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) {
                            code = "no-speech";
                            message = "لم أسمع أي صوت. اضغط الميكروفون وحاول مرة أخرى.";
                        } else if (error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS) {
                            code = "not-allowed";
                            message = "لم يُسمح باستخدام الميكروفون. اسمح بالوصول من إعدادات التطبيق.";
                        } else if (error == SpeechRecognizer.ERROR_NETWORK || error == SpeechRecognizer.ERROR_NETWORK_TIMEOUT) {
                            code = "network";
                            message = "خدمة التعرّف على الصوت تحتاج اتصالاً بالإنترنت.";
                        } else if (error == SpeechRecognizer.ERROR_CLIENT) {
                            code = "aborted";
                            message = "";
                        }
                        pending.resolve(errorResult(code, message));
                    }

                    @Override
                    public void onResults(Bundle results) {
                        PluginCall pending = listenCall;
                        listenCall = null;
                        JSObject result = new JSObject();
                        ArrayList<String> matches = results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                        String text = (matches != null && !matches.isEmpty() && matches.get(0) != null) ? matches.get(0) : "";
                        result.put("text", text);
                        if (text.trim().isEmpty()) {
                            result.put("error", "no-speech");
                            result.put("message", "لم أسمع أمراً واضحاً. اضغط الميكروفون وتحدّث مرة أخرى.");
                        }
                        if (pending != null) pending.resolve(result);
                    }
                });

                Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, "ar-SA");
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, "ar-SA");
                intent.putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, getContext().getPackageName());
                intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
                recognizer.startListening(intent);
            } catch (Exception ex) {
                PluginCall pending = listenCall;
                listenCall = null;
                if (pending != null) {
                    pending.resolve(errorResult("error", "تعذّر تشغيل الميكروفون. حاول مرة أخرى."));
                }
            }
        });
    }

    @PluginMethod
    public void stop(PluginCall call) {
        mainHandler.post(() -> {
            if (recognizer != null) {
                try {
                    recognizer.cancel();
                } catch (Exception ignored) {
                }
            }
            PluginCall pending = listenCall;
            listenCall = null;
            if (pending != null) {
                pending.resolve(errorResult("aborted", ""));
            }
        });
        call.resolve();
    }

    @PluginMethod
    public void speak(PluginCall call) {
        String text = call.getString("text", "");
        if (text == null || text.trim().isEmpty() || tts == null) {
            call.resolve();
            return;
        }
        try {
            if (ttsReady) {
                tts.setLanguage(new Locale("ar", "SA"));
                float pitch = (float) call.getDouble("pitch", 1.0);
                float rate = (float) call.getDouble("rate", 1.0);
                tts.setPitch(pitch);
                tts.setSpeechRate(rate);
                tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "voice-assistant");
            }
        } catch (Exception ignored) {
        }
        call.resolve();
    }

    @PluginMethod
    public void stopSpeaking(PluginCall call) {
        try {
            if (tts != null) tts.stop();
        } catch (Exception ignored) {
        }
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        if (recognizer != null) {
            try {
                recognizer.destroy();
            } catch (Exception ignored) {
            }
            recognizer = null;
        }
        if (tts != null) {
            try {
                tts.stop();
                tts.shutdown();
            } catch (Exception ignored) {
            }
            tts = null;
        }
        super.handleOnDestroy();
    }
}
