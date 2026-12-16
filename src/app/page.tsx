import React, { Suspense } from "react";
import { WallShell } from "@/components/WallShell";

export default function HomePage() {
  return (
    <Suspense
      fallback={
        <main className="h-dvh w-screen overflow-hidden bg-[#FFF7E8]" />
      }
    >
      <WallShell />
    </Suspense>
  );
}
