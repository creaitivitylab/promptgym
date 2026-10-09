import type { Metadata } from "next";
import localFont from "next/font/local";
import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import "./globals.css";

const geistSans = localFont({
  src: "./fonts/GeistVF.woff",
  variable: "--font-geist-sans",
  weight: "100 900",
});
const geistMono = localFont({
  src: "./fonts/GeistMonoVF.woff",
  variable: "--font-geist-mono",
  weight: "100 900",
});

export const metadata: Metadata = {
  title: "PromptGym",
  description: "Practice delegating work to AI agents.",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const {
    data: { user },
  } = await createClient().auth.getUser();

  return (
    <html lang="en">
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased`}
      >
        <header className="flex items-center gap-4 border-b p-3">
          <Link href="/challenges" className="font-semibold">
            PromptGym
          </Link>
          {user && (
            <>
              <Link href="/challenges">Challenges</Link>
              <span className="ml-auto text-sm">{user.email}</span>
              <form action="/auth/signout" method="post">
                <button type="submit" className="text-sm underline">
                  Sign out
                </button>
              </form>
            </>
          )}
        </header>
        {children}
      </body>
    </html>
  );
}
