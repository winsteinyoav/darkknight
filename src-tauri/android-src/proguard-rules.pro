# DarkKnight Android Release R8 / ProGuard Rules
# Preserve WebView @JavascriptInterface bridge methods (including shareFileToSheet)
# so R8 never obfuscates or strips them.

-keepattributes JavascriptInterface
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.darkknight.app.AndroidGalleryBridge {
    public *;
    public void shareFileToSheet(java.lang.String, java.lang.String, java.lang.String, java.lang.String);
}
-keep class com.darkknight.app.AndroidAuthVault {
    public *;
}
-keep class com.darkknight.app.AndroidWifiSyncManager {
    public *;
}
-keep class com.darkknight.app.DarkKnightSyncService {
    public *;
}
-keep class com.darkknight.app.DarkKnightWifiJobService {
    public *;
}
-keep class com.darkknight.app.MainActivity {
    public *;
}
