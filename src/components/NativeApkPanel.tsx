import { useState } from "react";
import { Cpu, CheckCircle2, Copy, Check, Terminal, Smartphone, Layers } from "lucide-react";

const BUILD_CMDS = `# 1) Android Studio / Gradle로 바로 APK 빌드
cd native-android
./gradlew assembleRelease

# 생성된 초경량 APK 위치
# native-android/app/build/outputs/apk/release/app-release-unsigned.apk`;

const WORKFLOW_TIP = `GitHub 저장소에 푸시하면 .github/workflows/build-apk.yml 이 자동으로 C++20 NDK를 컴파일해 APK 아티팩트를 만들어 줍니다.`;

const MODULES = [
  {
    name: "core/mania_engine.cpp",
    role: "C++20 무할당 4K 판정·롱노트 엔진 (OD 판정창, 100만점 ScoreV2, HP 게이지)",
  },
  {
    name: "core/osu_parser.cpp",
    role: "네이티브 .osu 채보 파서 (4K 레인 매핑, BPM, 롱노트 endTime 파싱)",
  },
  {
    name: "app/src/main/cpp/android_main.cpp",
    role: "Android NativeActivity + OpenGL ES 3.0 세로 렌더러 + AAudio 저지연 오디오 + 멀티터치",
  },
  {
    name: "app/src/main/cpp/CMakeLists.txt",
    role: "-O3 -flto -ffast-math 최적화 NDK 네이티브 빌드 설정 (arm64-v8a / armeabi-v7a)",
  },
];

export default function NativeApkPanel() {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(BUILD_CMDS);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // clipboard blocked
    }
  };

  return (
    <div className="space-y-4 text-sm">
      <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 space-y-1.5">
        <div className="flex items-center gap-2 text-emerald-300 font-bold text-xs">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>C++20 네이티브 코어 + Android NDK APK 소스 포함됨</span>
        </div>
        <p className="text-xs text-slate-300 leading-relaxed" style={{ wordBreak: "keep-all" }}>
          Unity나 무거운 웹뷰 대신 <strong className="text-white">순수 C++20 + OpenGL ES 3.0 + AAudio</strong>로
          작성해 APK 용량과 터치 지연을 최소화했어요. 이 웹 화면에서는 동일한 판정 엔진으로 바로 플레이를 검증하고,
          PC 또는 GitHub Actions에서 바로 APK로 빌드할 수 있어요.
        </p>
      </div>

      {/* Spec Highlights */}
      <div className="grid grid-cols-3 gap-2">
        <div className="p-2.5 rounded-lg bg-slate-900/80 border border-slate-800 text-center">
          <Cpu className="w-4 h-4 text-sky-400 mx-auto mb-1" />
          <p className="text-[11px] font-bold text-white">C++20 코어</p>
          <p className="text-[10px] text-slate-400">무할당 핫루프</p>
        </div>
        <div className="p-2.5 rounded-lg bg-slate-900/80 border border-slate-800 text-center">
          <Smartphone className="w-4 h-4 text-rose-400 mx-auto mb-1" />
          <p className="text-[11px] font-bold text-white">세로 고정</p>
          <p className="text-[10px] text-slate-400">OpenGL ES 3.0</p>
        </div>
        <div className="p-2.5 rounded-lg bg-slate-900/80 border border-slate-800 text-center">
          <Layers className="w-4 h-4 text-amber-300 mx-auto mb-1" />
          <p className="text-[11px] font-bold text-white">AAudio</p>
          <p className="text-[10px] text-slate-400">저지연 히트사운드</p>
        </div>
      </div>

      {/* Module Breakdown */}
      <div className="space-y-1.5">
        <p className="text-xs font-bold text-slate-300">포함된 네이티브 소스 구조</p>
        <div className="space-y-1.5">
          {MODULES.map((m) => (
            <div key={m.name} className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800/90">
              <p className="text-xs font-mono font-semibold text-sky-300">{m.name}</p>
              <p className="text-[11px] text-slate-400 mt-0.5 leading-snug" style={{ wordBreak: "keep-all" }}>
                {m.role}
              </p>
            </div>
          ))}
        </div>
      </div>

      {/* Build Command Box */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <span className="text-xs font-bold text-slate-300 inline-flex items-center gap-1.5">
            <Terminal className="w-3.5 h-3.5 text-sky-400" /> 내 PC에서 APK 빌드하기
          </span>
          <button
            type="button"
            onClick={handleCopy}
            className="text-[11px] px-2 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 inline-flex items-center gap-1 transition"
          >
            {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
            {copied ? "복사됨" : "명령 복사"}
          </button>
        </div>
        <pre className="p-3 rounded-xl bg-[#070912] border border-slate-800 text-[11px] font-mono text-slate-300 overflow-x-auto leading-relaxed">
          {BUILD_CMDS}
        </pre>
        <p className="text-[11px] text-slate-400 leading-relaxed" style={{ wordBreak: "keep-all" }}>
          {WORKFLOW_TIP}
        </p>
      </div>
    </div>
  );
}
