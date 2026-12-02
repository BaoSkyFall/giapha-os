import { NOINDEX } from "@/lib/seo";

export const metadata = { title: "Đăng nhập", robots: NOINDEX };

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
