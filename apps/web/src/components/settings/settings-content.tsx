"use client";

import { useEffect, useRef, useState } from "react";
import { dateLocale } from "@drafto/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardHeader, CardBody } from "@/components/ui/card";
import { AboutSection } from "@/components/settings/about-section";
import { DeleteAccountSection } from "@/components/settings/delete-account-section";
import { LanguageSection } from "@/components/settings/language-section";
import { StorageUsageSection } from "@/components/settings/storage-usage-section";
import { ContentUsageSection } from "@/components/settings/content-usage-section";
import { usePageOrigin } from "@/hooks/use-page-origin";
import { useTranslation } from "@/hooks/use-translation";
import { describeApiError } from "@/lib/i18n/api-error-copy";
import { POLISH_ENABLED } from "@/lib/i18n/config";

interface ApiKey {
  id: string;
  key_prefix: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

// A just-generated key, shown once. The id ties the box to the key's row, so revoking that row
// can clear it.
interface RevealedKey {
  id: string;
  key: string;
}

interface SettingsContentProps {
  // Short commit SHA of the running build, read on the server by `settings/page.tsx`. The build
  // line is left out when it's unknown (e.g. locally).
  buildCommit?: string | null;
}

export function SettingsContent({ buildCommit }: Readonly<SettingsContentProps>) {
  const i18n = useTranslation();
  const { t } = i18n;
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [newKeyName, setNewKeyName] = useState("");
  const [revealedKey, setRevealedKey] = useState<RevealedKey | null>(null);
  const [error, setError] = useState<string | null>(null);
  const hasFetched = useRef(false);
  const origin = usePageOrigin();

  async function fetchKeys() {
    const res = await fetch("/api/api-keys");
    if (res.ok) {
      const data = await res.json();
      setKeys(data);
    }
    setLoading(false);
  }

  useEffect(() => {
    if (hasFetched.current) return;
    hasFetched.current = true;
    void fetchKeys();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleCreate = async () => {
    setCreating(true);
    setError(null);
    setRevealedKey(null);

    const res = await fetch("/api/api-keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: newKeyName }),
    });

    if (res.ok) {
      const data = (await res.json()) as RevealedKey;
      setRevealedKey({ id: data.id, key: data.key });
      setNewKeyName("");
      await fetchKeys();
    } else {
      const body: unknown = await res.json();
      setError(describeApiError(body, t("settings.createKeyFailed"), i18n));
    }
    setCreating(false);
  };

  const handleRevoke = async (id: string) => {
    const res = await fetch(`/api/api-keys/${id}`, { method: "DELETE" });
    if (res.ok) {
      // A revoked key no longer works, so stop offering its value for copying. The functional
      // update compares against the latest box, in case a new key was generated meanwhile.
      setRevealedKey((current) => (current?.id === id ? null : current));
      await fetchKeys();
    }
  };

  const formatDate = (value: string) => new Date(value).toLocaleDateString(dateLocale(i18n.locale));

  const activeKeys = keys.filter((k) => !k.revoked_at);

  return (
    <div className="mx-auto max-w-2xl p-8">
      <h1 className="text-fg mb-2 text-2xl font-bold">{t("settings.title")}</h1>
      <p className="text-fg-muted mb-8 text-sm">{t("settings.intro")}</p>

      <Card>
        <CardHeader>
          <h2 className="text-fg text-lg font-semibold">{t("settings.apiKeys")}</h2>
          <p className="text-fg-muted text-sm">{t("settings.apiKeysHint")}</p>
        </CardHeader>
        <CardBody>
          {/* Create new key */}
          <div className="mb-6 flex gap-2">
            <Input
              value={newKeyName}
              onChange={(e) => setNewKeyName(e.target.value)}
              placeholder={t("settings.keyNamePlaceholder")}
              inputSize="sm"
              className="flex-1"
            />
            <Button size="sm" onClick={handleCreate} loading={creating} disabled={creating}>
              {t("settings.generateKey")}
            </Button>
          </div>

          {/* Revealed key (shown once) */}
          {revealedKey && (
            <div className="bg-success-bg border-success mb-6 rounded-md border p-4">
              <p className="text-fg mb-1 text-sm font-medium">{t("settings.newKey")}</p>
              <code className="text-fg bg-bg-muted block rounded px-2 py-1 font-mono text-sm break-all">
                {revealedKey.key}
              </code>
              <Button
                size="sm"
                variant="secondary"
                className="mt-2"
                onClick={() => {
                  void navigator.clipboard.writeText(revealedKey.key);
                }}
              >
                {t("settings.copy")}
              </Button>
            </div>
          )}

          {error && (
            <div className="bg-error-bg text-error mb-4 rounded-md p-3 text-sm">{error}</div>
          )}

          {/* Key list */}
          {loading ? (
            <p className="text-fg-muted text-sm">{t("common.loadingEllipsis")}</p>
          ) : activeKeys.length === 0 ? (
            <p className="text-fg-muted text-sm">{t("settings.noKeys")}</p>
          ) : (
            <ul className="divide-border divide-y">
              {activeKeys.map((key) => (
                <li key={key.id} className="flex items-center justify-between py-3">
                  <div>
                    <p className="text-fg text-sm font-medium">{key.name}</p>
                    <p className="text-fg-subtle text-xs">
                      <code>{key.key_prefix}...</code>
                      {" · "}
                      {t("settings.keyCreated", { date: formatDate(key.created_at) })}
                      {key.last_used_at && (
                        <>
                          {" · "}
                          {t("settings.keyLastUsed", { date: formatDate(key.last_used_at) })}
                        </>
                      )}
                    </p>
                  </div>
                  <Button size="sm" variant="danger" onClick={() => handleRevoke(key.id)}>
                    {t("settings.revoke")}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </CardBody>
      </Card>

      {/* MCP connection info */}
      <Card className="mt-6">
        <CardHeader>
          <h2 className="text-fg text-lg font-semibold">{t("settings.connectTitle")}</h2>
        </CardHeader>
        <CardBody>
          <p className="text-fg-muted mb-3 text-sm">{t("settings.connectHint")}</p>
          <code className="text-fg bg-bg-muted block overflow-x-auto rounded-md p-3 font-mono text-sm">
            {JSON.stringify(
              {
                mcpServers: {
                  drafto: {
                    url: `${origin}/api/mcp`,
                    headers: {
                      Authorization: "Bearer YOUR_API_KEY",
                    },
                  },
                },
              },
              null,
              2,
            )}
          </code>
        </CardBody>
      </Card>

      {POLISH_ENABLED && <LanguageSection className="mt-6" />}

      <StorageUsageSection className="mt-6" />

      <ContentUsageSection className="mt-6" />

      <DeleteAccountSection className="mt-6" />

      <AboutSection className="mt-6" buildCommit={buildCommit} />
    </div>
  );
}
