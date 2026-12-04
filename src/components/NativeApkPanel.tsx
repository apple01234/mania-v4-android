import { useState } from "react";
import { Cpu, CheckCircle2, Copy, Check, Terminal, Smartphone, Layers, ExternalLink } from "lucide-react";

const BUILD_CMDS = `# 1) Android Studio / Gradle로 바로 APK 빌드
cd native-android
gradle assembleRelease

# 생성된 고성능 APK 위치 (v1.2.1)
# native-android/app/build/outputs/apk/release/MANIA-V4-4K-portrait-release.apk`;

const REPO_URL = "https://github.com/apple01234/mania-v4-android";
const RELEASE_URL = "https://github.com/apple01234/mania-v4-android/releases/tag/v1.2.1";

const MODULES = [
  {
    name: "core/mania_engine.cpp & osu_parser.cpp",
    role: "C++20 무할당 4K 판정·롱노트·히트에러·AUTO 엔진 + BOM/중복제거 .osu 파서",
  },
  {
    name: "java/.../ManiaActivity.java",
    role: "안드로이드 파일 선택기(.osu/.osz) + ZIP 해제 + MediaCodec 실제 음원 PCM 디코딩",
  },
  {
    name: "app/src/main/cpp/android_main.cpp",
    role: "하드웨어 타임스탬프 멀티터치 + 서클/바형 4x MSAA OpenGL ES 3.0 + 스테레오 AAudio(외부 음원+신스)",
  },
  {
    name: "app/src/main/cpp/CMakeLists.txt",
    role: "-O3 -ffast-math 최적화 NDK 네이티브 빌드 (arm64-v8a / armeabi-v7a)",
  },
] as const;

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
      <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 space-y-2">
        <div className="flex items-center gap-2 text-emerald-300 font-bold text-xs">
          <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>C++20 Android APK v1.2.1 (화면 호환성 수정 · 불러오기 · 서클 노트)</span>
        </div>
        <p className="text-xs text-slate-300 leading-relaxed">
          상단 <strong className="text-white" translate="no">LOAD</strong> 버튼으로 폰의{" "}
          <strong className="text-white" translate="no">.osu / .osz</strong> 채보와 실제 음원(MP3·OGG·WAV)을 바로 불러오고,{" "}
          <strong className="text-white" translate="no">CIR / BAR</strong> 버튼으로 서클 노트와 바형 노트를 즉시 전환할 수 있어요.
        </p>
        <div className="flex flex-wrap gap-2 pt-0.5">
          <a
            href={RELEASE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="mania-chamfer-sm inline-flex items-center gap-1.5 px-3 py-1.5 bg-emerald-400 text-slate-950 font-bold text-xs hover:bg-emerald-300 transition-colors"
          >
            <span>APK 릴리스 열기</span>
            <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
          </a>
          <a
            href={REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900/90 border border-slate-700 text-slate-200 font-semibold text-xs hover:border-sky-400 transition-colors"
          >
            <span translate="no">GitHub</span>
            <span>저장소</span>
            <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
          </a>
        </div>
      </div>

      {/* Spec Highlights */}
      <div className="grid grid-cols-3 gap-2">
        <div className="p-2.5 rounded-lg bg-slate-900/80 border border-slate-800 text-center">
          <Cpu className="w-4 h-4 text-sky-400 mx-auto mb-1" aria-hidden="true" />
          <p className="text-[11px] font-bold text-white" translate="no">
            C++20
          </p>
          <p className="text-[10px] text-slate-400">무할당 핫루프</p>
        </div>
        <div className="p-2.5 rounded-lg bg-slate-900/80 border border-slate-800 text-center">
          <Smartphone className="w-4 h-4 text-rose-400 mx-auto mb-1" aria-hidden="true" />
          <p className="text-[11px] font-bold text-white">세로 고정</p>
          <p className="text-[10px] text-slate-400" translate="no">
            OpenGL ES 3.0
          </p>
        </div>
        <div className="p-2.5 rounded-lg bg-slate-900/80 border border-slate-800 text-center">
          <Layers className="w-4 h-4 text-amber-300 mx-auto mb-1" aria-hidden="true" />
          <p className="text-[11px] font-bold text-white" translate="no">
            AAudio
          </p>
          <p className="text-[10px] text-slate-400">저지연 타격음</p>
        </div>
      </div>

      {/* Module Breakdown */}
      <div className="space-y-1.5">
        <p className="text-xs font-bold text-slate-300">포함된 네이티브 소스 구조</p>
        <div className="space-y-1.5">
          {MODULES.map((m) => (
            <div key={m.name} className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800/90">
              <p className="text-xs font-mono font-semibold text-sky-300" translate="no">
                {m.name}
              </p>
              <p className="text-[11px] text-slate-400 mt-0.5 leading-snug">{m.role}</p>
            </div>
          ))}
        </div>
      </div>

      {/* Build Command Box */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <span className="text-xs font-bold text-slate-300 inline-flex items-center gap-1.5">
            <Terminal className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" /> 내 PC에서 직접 빌드하기
          </span>
          <button
            type="button"
            onClick={handleCopy}
            className="text-[11px] px-2 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 inline-flex items-center gap-1 transition-colors"
          >
            {copied ? (
              <Check className="w-3 h-3 text-emerald-400" aria-hidden="true" />
            ) : (
              <Copy className="w-3 h-3" aria-hidden="true" />
            )}
            <span>{copied ? "복사됨" : "명령 복사"}</span>
          </button>
        </div>
        <pre
          translate="no"
          className="p-3 rounded-xl bg-[#070912] border border-slate-800 text-[11px] font-mono text-slate-300 overflow-x-auto leading-relaxed"
        >
          {BUILD_CMDS}
        </pre>
      </div>
    </div>
  );
}
