import type { Metadata } from "next";
import { Suspense } from "react";
import { SalesFallback } from "@/components/sales/draft-shared";
import { SaveContactScreen } from "@/screens/sales/save-contact";

export const metadata: Metadata = { title: "Copy from YouTube — Sales — Venture Studio OS" };

export default function Page() { return <Suspense fallback={<SalesFallback />}><SaveContactScreen /></Suspense>; }
