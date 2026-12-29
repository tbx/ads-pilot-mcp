// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Stands in for Google in server.test.ts: sign-in and one Google Ads account.

export const ACCOUNT = "1234567890";
export const OWN_CLIENT = "own.apps.googleusercontent.com";

const ADS = "https://www.googleapis.com/auth/adwords";
const failure = (errorCode: object, message: string, status = 400) => Response.json({ error: { code: status, message: "Request contains an invalid argument.", details: [
  { "@type": "type.googleapis.com/google.ads.googleads.v26.errors.GoogleAdsFailure", requestId: "r1", errors: [{ errorCode, message }] }] } }, { status });

export class FakeGoogle {
  /** Who picks an account on Google's page */
  person: { sub: string; email: string; email_verified: boolean; name?: string } = { sub: "u1", email: "me@example.com", email_verified: true };
  scope = `openid ${ADS}`;
  /** Seconds a new token is valid */
  validFor = 3600;
  /** Google's answer to a renewal, e.g. "invalid_grant" */
  refuseRenewal: string | null = null;
  budget = 40_000_000;
  /** Every request, for the assertions */
  asked: { url: string; headers: Headers; body: any }[] = [];
  #tokens = 0;
  /** Emails the operator's website has sent, and how it collects them */
  mails: any[] = [];
  #collect: (code: string) => Promise<Response>;

  constructor(collect: (code: string) => Promise<Response>) {
    this.#collect = collect;
  }

  answer = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const text = await request.text();
    if (url.href === "https://oauth2.googleapis.com/token") {
      const form = Object.fromEntries(new URLSearchParams(text));
      this.asked.push({ url: url.href, headers: request.headers, body: form });
      if (form.grant_type === "refresh_token" && this.refuseRenewal) return Response.json({ error: this.refuseRenewal }, { status: 400 });
      const claims = { aud: form.client_id, ...this.person };
      const idToken = `x.${btoa(JSON.stringify(claims)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")}.x`;
      return Response.json({ access_token: `google-${++this.#tokens}`, expires_in: this.validFor, scope: this.scope,
        ...(form.grant_type === "authorization_code" ? { refresh_token: "google-refresh", id_token: idToken } : {}) });
    }
    if (url.hostname === "chat.example.com") {
      this.asked.push({ url: url.href, headers: request.headers, body: JSON.parse(text) });
      return new Response("ok");
    }
    if (url.pathname === "/api/mail.php") {
      this.asked.push({ url: url.href, headers: request.headers, body: null });
      const mail = await this.#collect(request.headers.get("x-ads-pilot-code") ?? "");
      if (mail.ok) this.mails.push(await mail.json());
      return new Response(null, { status: mail.ok ? 204 : 403 });
    }
    if (url.hostname !== "googleads.googleapis.com") return new Response("unexpected request", { status: 500 });
    const body = text ? JSON.parse(text) : null;
    this.asked.push({ url: url.href, headers: request.headers, body });
    return this.#ads(url.pathname, body);
  };

  #ads(path: string, body: any): Response {
    if (path.endsWith("customers:listAccessibleCustomers")) return Response.json({ resourceNames: [`customers/${ACCOUNT}`] });
    if (path.endsWith("campaignBudgets:mutate")) {
      const [{ update }] = body.operations;
      if (!body.validateOnly) this.budget = Number(update.amountMicros);
      return Response.json({ results: [{ resourceName: update.resourceName }] });
    }
    if (path.endsWith("/assets:mutate")) return Response.json({ results: [{ resourceName: `customers/${ACCOUNT}/assets/77` }] });
    if (path.endsWith("geoTargetConstants:suggest")) {
      return Response.json({ geoTargetConstantSuggestions: body.locationNames.names.map((searchTerm: string) => ({ searchTerm,
        geoTargetConstant: { resourceName: "geoTargetConstants/2620", id: "2620", name: searchTerm, canonicalName: searchTerm, targetType: "Country", status: "ENABLED" } })) });
    }
    if (path.endsWith("googleAds:mutate")) { // new objects get an ID each, temporary names are replaced
      return Response.json(body.validateOnly ? {} : { mutateOperationResponses: body.mutateOperations.map((operation: any, i: number) => {
        const [[kind, { create }]] = Object.entries<any>(operation);
        return { [kind.replace("Operation", "Result")]: { resourceName: create.resourceName?.replace(/-\d+$/, String(900 + i)) ?? `customers/${ACCOUNT}/other/${i}` } };
      }) });
    }
    if (path.endsWith("googleAdsFields:search")) return Response.json({ results: [{ name: "campaign.start_date_time" }, { name: "campaign.name" }] });
    if (!path.endsWith("googleAds:searchStream")) return failure({ requestError: "UNKNOWN" }, "Not in the fake account");
    if (body.query.includes("campaign.start_date ")) return failure({ queryError: "UNRECOGNIZED_FIELD" }, "Unrecognized field in the query: 'campaign.start_date'.");
    if (body.query.includes("FROM change_event")) return Response.json([]);
    // The way the REST API answers: camelCase, 64 bit numbers as text, fields without a value left out
    return Response.json([{ results: [{
      customer: { resourceName: `customers/${ACCOUNT}`, id: ACCOUNT, descriptiveName: "Fjord Coffee", currencyCode: "EUR", manager: false, status: "ENABLED" },
      campaign: { resourceName: `customers/${ACCOUNT}/campaigns/555`, id: "555", name: "Coffee", status: "ENABLED" },
      campaignBudget: { resourceName: `customers/${ACCOUNT}/campaignBudgets/7`, amountMicros: String(this.budget), explicitlyShared: false, referenceCount: "1" },
    }] }]);
  }
}
