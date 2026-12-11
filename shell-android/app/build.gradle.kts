import java.util.Properties as JavaProperties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// 发布签名：keystore.properties 不进仓库（见 .gitignore）。
// 文件不在时就跳过签名，assembleRelease 仍可产出**未签名**包，方便别人构建。
val keystoreProps = JavaProperties().apply {
    val f = rootProject.file("keystore.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}
val hasReleaseSigning = keystoreProps.getProperty("storeFile") != null

android {
    namespace = "com.pod.app"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.pod.app"
        minSdk = 26
        targetSdk = 34
        versionCode = 24
        versionName = "0.8.0"
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = file(keystoreProps.getProperty("storeFile"))
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias")
                keyPassword = keystoreProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            // 有签名配置才启用，否则产出未签名包
            if (hasReleaseSigning) signingConfig = signingConfigs.getByName("release")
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
