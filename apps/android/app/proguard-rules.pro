-keepattributes *Annotation*, InnerClasses, Signature
-dontwarn okio.**
-dontwarn okhttp3.**

# Keep Kotlinx Serialization generated serializers
-keepattributes RuntimeVisibleAnnotations, AnnotationDefault
-keepclassmembers class kotlinx.serialization.json.** {
    *** Companion;
}
-keepclasseswithmembers class kotlinx.serialization.json.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep,includedescriptorclasses class codes.t3.android.protocol.**$$serializer { *; }
-keepclassmembers class codes.t3.android.protocol.** {
    *** Companion;
}
-keepclasseswithmembers class codes.t3.android.protocol.** {
    kotlinx.serialization.KSerializer serializer(...);
}

# Preserve JNI symbols exported by native `libt3_link_ffi.so`
-keep class codes.t3.android.protocol.T3LinkNative {
    *;
}
