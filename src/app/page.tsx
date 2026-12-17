import React, { Suspense } from "react";
import { WallShell } from "@/components/WallShell";

export default function HomePage() {
  return (
    <>
      <section className="sr-only" aria-label="একটা দেয়াল পরিচিতি">
        <h2>একটা দেয়াল (Ekta Deyal / Ekta Dewal) — অনন্ত আঁকার ও লেখার দেয়াল</h2>
        <p>
          ektadeyal.site হলো একটি ওপেন, লগইন-ছাড়া অনন্ত ডিজিটাল দেয়াল (Ekta Deyal) যেখানে সবাই
          মিলে ছবি আঁকতে, বাংলা ও ইংরেজিতে মনের কথা লিখতে, পেন্সিল অ্যাভাটার হয়ে ঘুরে বেড়াতে এবং
          লাইভ চ্যাট করতে পারে।
        </p>
      </section>
      <Suspense
        fallback={
          <main className="h-dvh w-screen overflow-hidden bg-[#FFF7E8]" />
        }
      >
        <WallShell />
      </Suspense>
    </>
  );
}
