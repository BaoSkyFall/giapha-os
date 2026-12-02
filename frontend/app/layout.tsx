import type { Metadata } from "next";
import { Inter, Playfair_Display } from "next/font/google";
import { AuthProvider } from "@/components/AuthProvider";
import NavigationProgress from "@/components/NavigationProgress";
import AiChatWidget from "@/components/AiChatWidget";
import { Analytics } from "@vercel/analytics/next";
import { getUser, getProfile } from "@/lib/auth/session";
import { DEFAULT_OG_IMAGE, JsonLd, ORGANIZATION_JSON_LD, SITE_URL } from "@/lib/seo";
import config from "./config";
import "./globals.css";

const inter = Inter({
  subsets: ["latin", "vietnamese"],
  variable: "--font-inter",
});
const playfair = Playfair_Display({
  subsets: ["latin", "vietnamese"],
  variable: "--font-playfair",
});
// Pages set their own title/description/canonical (lib/seo.ts pageMetadata). No canonical here:
// a layout canonical would be inherited by every page and point them all at the homepage.
export const metadata: Metadata = {
  title: {
    default: `${config.siteName} – Gia phả dòng họ Phạm Phú`,
    template: `%s | ${config.siteName}`,
  },
  description:
    "Gia phả số hóa dòng họ Phạm Phú gốc Đông Bàn, Quảng Nam: phả hệ, tiểu sử tiền nhân, tư liệu và sự kiện của tộc.",
  metadataBase: new URL(SITE_URL),
  openGraph: {
    title: "Tộc Phạm Phú",
    description:
      "Gia phả dòng họ Phạm Phú - Lưu giữ truyền thống, kết nối thế hệ.",
    siteName: "Tộc Phạm Phú",
    images: [DEFAULT_OG_IMAGE],
    locale: "vi_VN",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "Tộc Phạm Phú",
    description:
      "Gia phả dòng họ Phạm Phú - Lưu giữ truyền thống, kết nối thế hệ.",
    images: [DEFAULT_OG_IMAGE.url],
  },
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const user = await getUser();
  const profile = user ? await getProfile(user.id) : null;

  return (
    <html lang="vi">
      <head>
        <link
          href="https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:opsz,wght,FILL,GRAD@24,400,0,0"
          rel="stylesheet"
        />
      </head>
      <body
        className={`${inter.variable} ${playfair.variable} font-sans antialiased relative`}
      >
        <AuthProvider user={user} profile={profile}>
          <NavigationProgress />
          {children}
          <AiChatWidget />
        </AuthProvider>
        <Analytics />
        <JsonLd data={ORGANIZATION_JSON_LD} />
      </body>
    </html>
  );
}

