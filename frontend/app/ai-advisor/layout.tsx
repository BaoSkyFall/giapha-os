import Header from "@/components/Header";
import config from "@/app/config";
import { NOINDEX } from "@/lib/seo";

export const metadata = {
  title: "Trợ lý AI",
  description: "Hỏi đáp về thành viên và lịch sử dòng họ",
  robots: NOINDEX,
};

/** App-style layout: site header + a full-height chat workspace (no footer, as in pen 07). */
export default function AiAdvisorLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-rice-paper">
      <Header siteName={config.siteName} />
      <main className="flex min-h-0 flex-1 flex-col overflow-y-auto">{children}</main>
    </div>
  );
}
