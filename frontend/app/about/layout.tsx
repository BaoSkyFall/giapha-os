import { pageMetadata } from "@/lib/seo";

export const metadata = pageMetadata({
  title: "Giới thiệu – Nguồn gốc và lịch sử dòng họ",
  description:
    "Nguồn gốc họ Phạm Phú (范富) tại Đông Bàn, Quảng Nam, sơ đồ phả hệ, xưng hô và nhắc ngày giỗ của dòng tộc.",
  path: "/about",
});

export default function AboutLayout({ children }: { children: React.ReactNode }) {
  return children;
}
