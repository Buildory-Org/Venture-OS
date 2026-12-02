import type { Metadata } from "next";
import { Suspense } from "react";
import { SalesFallback } from "@/components/sales/draft-shared";
import { SamplesScreen } from "@/screens/sales/samples";

export const metadata: Metadata = { title: "Samples — Sales — Venture Studio OS" };

export default function Page() { return <Suspense fallback={<SalesFallback />}><SamplesScreen /></Suspense>; }
