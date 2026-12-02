import Header from "@/components/Header";
import config from "@/app/config";

export const metadata = {
  title: "Trợ lý AI Tộc Phạm Phú",
  description: "Hỏi đáp về thành viên và lịch sử dòng họ",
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
