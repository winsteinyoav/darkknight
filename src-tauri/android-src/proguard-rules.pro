# DarkKnight Android Release R8 / ProGuard Rules
# Preserve WebView @JavascriptInterface bridge methods so R8 never obfuscates or strips them.

-keepattributes JavascriptInterface
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.darkknight.app.AndroidGalleryBridge {
    public *;
}
-keep class com.darkknight.app.MainActivity {
    public *;
}
