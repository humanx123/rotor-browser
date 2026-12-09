import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Release signing: keystore.properties lives OUTSIDE the repo.
// Folder comes from ROTOR_KEYS_DIR, default ~/.rotor-keys
val keysDir = File(System.getenv("ROTOR_KEYS_DIR") ?: "${System.getProperty("user.home")}/.rotor-keys")
val keyProps = Properties().apply {
    val f = File(keysDir, "keystore.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}

android {
    namespace = "io.github.humanx123.rotorbrowser"
    // tor-android 0.4.9.x is built against Android 37.2
    compileSdk = 37
    compileSdkMinor = 2

    defaultConfig {
        applicationId = "io.github.humanx123.rotorbrowser"
        minSdk = 24
        targetSdk = 35
        versionCode = 1
        versionName = "1.0.0"
    }

    signingConfigs {
        if (keyProps.isNotEmpty()) {
            create("release") {
                storeFile = File(keysDir, keyProps.getProperty("storeFile"))
                storePassword = keyProps.getProperty("storePassword")
                keyAlias = keyProps.getProperty("keyAlias")
                keyPassword = keyProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            if (keyProps.isNotEmpty()) signingConfig = signingConfigs.getByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    packaging {
        // libtor.so must be extractable on older devices
        jniLibs { useLegacyPackaging = true }
    }
}

kotlin {
    compilerOptions { jvmTarget.set(JvmTarget.JVM_17) }
}

dependencies {
    implementation("info.guardianproject:tor-android:0.4.9.18.1")
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.localbroadcastmanager:localbroadcastmanager:1.1.0")
    testImplementation("junit:junit:4.13.2")
}
