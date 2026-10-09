import { LoginForm } from "./login-form";

export default function LoginPage({ searchParams }: { searchParams: { error?: string } }) {
  return (
    <main className="mx-auto max-w-sm p-6">
      <h1 className="mb-4 text-xl font-semibold">Log in to PromptGym</h1>
      {searchParams.error && <p className="mb-4 text-red-700">That login link didn&apos;t work. Request a new one.</p>}
      <LoginForm />
    </main>
  );
}
