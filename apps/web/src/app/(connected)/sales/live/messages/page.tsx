import type { Metadata } from "next";
import { Suspense } from "react";
import { SalesFallback } from "@/components/sales/draft-shared";
import { HandSendScreen } from "@/screens/sales/hand-send";

export const metadata: Metadata = { title: "Send by hand — Sales — Venture Studio OS" };

export default function Page() { return <Suspense fallback={<SalesFallback />}><HandSendScreen /></Suspense>; }
