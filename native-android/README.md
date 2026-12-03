# MANIA-V4 — 초경량 C++20 Android APK (세로 4K osu!mania 에뮬레이터)

Java/Kotlin 런타임이나 무거운 게임 엔진 없이 **순수 C++20 + OpenGL ES 3.0 + AAudio + Android NativeActivity**로 구성된 초경량 세로 4K osu!mania 안드로이드 앱 소스입니다.

## 주요 특징
- **무할당 4K 판정 엔진 (`core/mania_engine.cpp`)**: osu!mania OD 기반 판정창(`MAX`, `300`, `200`, `100`, `50`, `MISS`), 롱노트(LN) 헤드/테일 판정, 100만점 ScoreV2
- **네이티브 `.osu` 파서 (`core/osu_parser.cpp`)**: 4K 레인 공식 `floor(x * 4 / 512)`, BPM, 롱노트 `endTime` 파싱
- **단일 드로우콜 OpenGL ES 3.0 세로 렌더러 (`android_main.cpp`)**: 세로 화면 고정(`portrait`), 멀티터치 4레인 동시 입력, AAudio 저지연 히트사운드

## 내 PC에서 APK 빌드하기
1. Android Studio(또는 Android SDK + NDK `26.3.11579264` + CMake `3.22.1`)를 설치합니다.
2. `native-android` 폴더를 Android Studio로 열거나 터미널에서 실행합니다:
   ```bash
   cd native-android
   gradle assembleDebug
   # 릴리스용: gradle assembleRelease
   ```
3. 생성된 APK 파일(`native-android/app/build/outputs/apk/debug/app-debug.apk`)을 스마트폰에 복사해 설치합니다.

## GitHub Actions로 자동 APK 빌드하기 (PC 설치 없이)
이 프로젝트를 GitHub에 푸시한 뒤 **Actions → Build MANIA-V4 Android APK**를 실행하면 자동으로 C++20 NDK를 컴파일해 설치 가능한 `.apk` 파일을 아티팩트로 다운로드할 수 있습니다.
