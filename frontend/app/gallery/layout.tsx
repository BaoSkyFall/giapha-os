import { NOINDEX, pageMetadata } from "@/lib/seo";

// The gallery still shows placeholder items (hardcoded in page.tsx), so keep it out of the index
// until it is backed by real photos.
export const metadata = {
  ...pageMetadata({
    title: "Thư viện ảnh",
    description: "Thư viện ảnh và tư liệu của dòng họ Phạm Phú.",
    path: "/gallery",
  }),
  robots: NOINDEX,
};

export default function GalleryLayout({ children }: { children: React.ReactNode }) {
  return children;
}
