plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val vCode = (project.findProperty("versionCode") as String?)?.toInt() ?: 1
val vName = (project.findProperty("versionName") as String?) ?: "1.0.$vCode"

android {
    namespace = "md.scorpan.myfuji"
    compileSdk = 34

    defaultConfig {
        applicationId = "md.scorpan.myfuji"
        minSdk = 28
        targetSdk = 34
        versionCode = vCode
        versionName = vName
        buildConfigField("String", "UPDATE_REPO", "\"mscorpan/myfuji\"")
    }

    signingConfigs {
        create("release") {
            // Keystore comes from the repository secrets MYFUJI_KEYSTORE (base64) and MYFUJI_KS_PASS
            storeFile = file(System.getenv("MYFUJI_KS_FILE") ?: "../myfuji.jks")
            storePassword = System.getenv("MYFUJI_KS_PASS")
            keyAlias = "myfuji"
            keyPassword = System.getenv("MYFUJI_KS_PASS")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("release")
        }
    }

    buildFeatures { buildConfig = true }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.webkit:webkit:1.11.0")
}
