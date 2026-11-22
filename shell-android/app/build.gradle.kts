plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.pod.app"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.pod.app"
        minSdk = 26
        targetSdk = 34
        versionCode = 1
        versionName = "0.1.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    // 打包时把 web/ 当资源：用 sourceSets 直接指向上一级目录，
    // 避免每次构建前手工复制一份（桌面壳踩过"打了旧副本"的坑）。
    sourceSets {
        getByName("main") {
            assets.srcDirs("src/main/assets")
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    // WebViewAssetLoader：把 assets 挂到 https:// 源，保证 fetch 同源可用
    implementation("androidx.webkit:webkit:1.11.0")
}
