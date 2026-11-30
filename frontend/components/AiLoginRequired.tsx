import { LockKeyhole, LogIn } from "lucide-react";
import Link from "next/link";

/** Shown on /ai-advisor to visitors who are not logged in: the AI assistant is members-only. */
export default function AiLoginRequired() {
  return (
    <section className="flex-1 flex items-center justify-center px-4 py-16">
      <div className="w-full max-w-md bg-white rounded-2xl border border-[#E8B931]/25 shadow-xl overflow-hidden text-center">
        <div className="h-1.5 w-full bg-linear-to-r from-[#E8B931] via-[#B31D1D] to-[#E8B931]" />
        <div className="px-6 py-10 sm:px-10">
          <div className="mx-auto mb-5 w-14 h-14 rounded-full bg-[#B31D1D]/10 flex items-center justify-center">
            <LockKeyhole className="w-7 h-7 text-[#B31D1D]" aria-hidden="true" />
          </div>
          <h1
            className="text-2xl font-bold text-[#B31D1D] mb-3"
            style={{ fontFamily: "'Playfair Display', serif" }}
          >
            Bạn cần đăng nhập
          </h1>
          <p className="text-slate-600 text-sm sm:text-base leading-relaxed mb-8">
            Trợ lý AI Tộc Phạm Phú chỉ dành cho thành viên đã đăng nhập. Vui lòng đăng nhập để
            hỏi đáp về thành viên và lịch sử dòng họ.
          </p>
          <Link
            href="/login?next=/ai-advisor"
            className="inline-flex items-center justify-center gap-2 w-full bg-[#B31D1D] hover:bg-[#9a1818] text-white font-semibold py-3 rounded-lg transition-colors shadow-md"
          >
            <LogIn className="w-4 h-4" aria-hidden="true" />
            Đăng nhập
          </Link>
          <Link
            href="/"
            className="inline-block mt-4 text-sm text-slate-500 hover:text-slate-700 transition-colors"
          >
            Về trang chủ
          </Link>
        </div>
      </div>
    </section>
  );
}
