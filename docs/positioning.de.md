# ads-pilot-mcp: Positionierung

Stand: 18.11.2026 · English version: [positioning.md](positioning.md)

## In einem Satz

**Google Ads über Claude lenken, mit Leitplanken für Agenturen.**

## Für wen

Agenturen, Berater und Inhouse-Teams, die mehrere Google-Ads-Konten betreuen, oft über ein Verwaltungskonto (MCC), und die Claude echte Arbeit im Konto überlassen wollen, ohne die Kontrolle abzugeben.

## Das Problem

Wer mit Claude in Google Ads arbeitet, hat heute die Wahl zwischen:

- **Gehosteten Diensten.** Sie können viel, aber Zugangsdaten und Kontodaten laufen über einen fremden Server.
- **Großen Open-Source-Servern.** Sie decken viele Plattformen mit sehr vielen Werkzeugen ab. Das ist mächtig, aber schwer zu überblicken und schwer zu prüfen.
- **Nur Auswerten.** Das ist sicher, aber jede Änderung bleibt Handarbeit in der Weboberfläche.

Für Agenturen kommt ein Risiko dazu, das kaum ein Werkzeug gezielt abfängt: **die Änderung im falschen Kundenkonto.** Über ein MCC hat ein Login Zugriff auf alle Kunden, und die Google-Ads-API hält eine Änderung im falschen Konto nicht auf.

## Die Antwort

| Prinzip | Was das konkret heißt |
|---|---|
| **Klein** | Wenige Werkzeuge für die tägliche Kontobetreuung. Claude wählt zuverlässig das richtige aus, und der Kontext bleibt frei für die eigentliche Arbeit. |
| **Lokal** | Läuft auf dem eigenen Rechner, mit dem eigenen Google-Cloud-Projekt. Kein Dienst dazwischen, keine Daten bei Dritten. |
| **Nachprüfbar** | Der ganze Code ist in einer Stunde gelesen. Wer ihn einsetzt, weiß, was er tut. |
| **Leitplanken** | Probelauf vor jeder Änderung, jedes Konto einzeln freigeschaltet, kein Löschen von Kampagnen, Anzeigen oder Keywords, Protokoll mit altem und neuem Wert. |

## Die Leitplanken im Detail

1. **Probelauf ist Standard.** Jede Änderung wird zuerst nur geprüft und zeigt alten und neuen Wert. Ausgeführt wird erst nach ausdrücklicher Bestätigung, innerhalb von 15 Minuten nach dem Probelauf. Wo die App die Frage anzeigen kann, ist das ein Klick, den nur Sie machen können, nicht Claude.
2. **Jedes Konto wird einzeln freigeschaltet.** Zunächst kann Claude nur lesen. Sie schalten jedes Konto einmal frei, direkt im Chat. Ein Verwaltungskonto öffnet nie alle Kunden auf einmal. Im freigeschalteten Konto gilt Ihre Zugriffsebene bei Google Ads, eigene Stufen müssen Sie nicht pflegen.
3. **Ein Profil pro Kunde.** Das Profil wird beim Start festgelegt. Jede Antwort nennt Profil und Kunden-ID.
4. **Kein Löschen.** Kampagnen, Anzeigengruppen, Anzeigen und Keywords werden nur pausiert. Entfernen geht nur bei Dingen, die man wieder hinzufügen kann, etwa negative Keywords oder Standorte. Einzige endgültige Ausnahme: Conversion-Aktionen, nach einer zweiten Bestätigung. Jede andere protokollierte Änderung lässt sich mit einem Aufruf zurücknehmen.
5. **Keine heiklen Bereiche.** Keine Abrechnung, Nutzer oder Kontoeinstellungen. Große Budgetsprünge, neue Gebotsstrategien und Änderungen an Conversion-Aktionen kommen mit einer deutlichen Warnung und brauchen eine zweite Bestätigung.
6. **Lückenloses Protokoll.** Jede ausgeführte Änderung mit Zeit, Profil, Konto, Objekt, altem und neuem Wert. So lässt sie sich gegenüber dem Kunden belegen und bei Bedarf von Hand zurücknehmen.

## Was es kann

**Version 1: Optimieren** (verfügbar)

- Konten auflisten, freie Abfragen (GAQL)
- Keywords, Anzeigen, Anzeigengruppen, Kampagnen und Performance-Max-Asset-Gruppen pausieren oder aktivieren
- Keywords zu Anzeigengruppen hinzufügen
- Gebotsanpassungen für Geräte und Uhrzeiten (Werbezeitplaner)
- Finale URL, Titel und Texte von Responsive Search Ads ändern
- Tagesbudgets von Kampagnen, jenseits Ihrer Grenzen mit zweiter Bestätigung
- Negative Keywords auf Kampagnen-, Anzeigengruppen-, Listen- und Kontoebene, auch für Performance Max
- Standort- und Sprachausrichtung, Suchnetzwerk-Partner und Displaynetzwerk
- Ziel-CPA und Ziel-ROAS, max. CPC bei manuellen Geboten
- Gebotsstrategie wechseln, auch als gemeinsame Strategie mehrerer Kampagnen mit getrennten Budgets
- Conversion-Aktionen: auflisten, aktivieren, ungenutzte entfernen, primär oder sekundär, Wert, Zählweise, Zeiträume
- Performance Max: Text-Assets, Suchthemen, Marken-Ausschlüsse
- Jede protokollierte Änderung mit einem Aufruf zurücknehmen
- Fertige Berichte: Kampagnen, Suchbegriffe (auch Performance Max), Performance-Max-Kanäle, Ausrichtung

**Ausblick**

| Version | Rolle von Claude | Inhalt |
|---|---|---|
| 2: Aufbauen | Kampagnenmanager | Suchkampagnen komplett anlegen (auf dem Server verfügbar). Neue Kampagnen starten pausiert und zählen sofort für die Limits des Kontos; darüber hinaus geht es nur mit einer zweiten Bestätigung. |
| 3: Erweitern | Spezialist | Performance-Max-Kampagnen mit Bildern und Videos anlegen (auf dem Server verfügbar), weitere Kampagnentypen, Keyword-Recherche |
| 4: Begleiten | Account Manager | Wiederkehrende Kontrollen und Berichte. Claude schlägt vor, der Mensch gibt frei. |

**Auf dem Mac oder auf dem eigenen Server.** Claude Desktop startet ads-pilot lokal auf dem Mac. Auf dem [eigenen Server](server.md) (HTTPS, mit Google-Anmeldung) wird daraus ein benutzerdefinierter Konnektor in Claude: nutzbar in claude.ai im Browser, in der Mobile-App und von Kollegen, und die Grundlage für regelmäßige Prüfungen in Version 4. Es bleibt selbst betrieben, mit dem eigenen Google-Cloud-Projekt.

Die Leitplanken gelten in jeder Version und in jeder Betriebsart.

## Was es bewusst nicht ist

- **Kein geteilter Google-Zugang.** Alle nutzen ihr eigenes Google-Cloud-Projekt, auf dem eigenen Mac, auf dem eigenen Server oder auf einem Server, den jemand für sie betreut.
- **Kein Alleskönner für alle Werbeplattformen.** Es geht nur um Google Ads, das aber gründlich.
- **Kein Autopilot.** Claude schlägt vor und setzt um, der Mensch gibt frei.

## Einordnung im Markt

Ohne Wertung, als Orientierung:

- **Googles eigener Google Ads MCP Server** ([googleads/google-ads-mcp](https://github.com/googleads/google-ads-mcp)) ist sehr gut für Auswertungen. Er schreibt bisher nur Assets, Labels und negative Keywords.
- **Gehostete Dienste** im Claude-Verzeichnis, etwa Adspirer, AdCopilot oder Windsor.ai, bieten viele Plattformen und viele Funktionen. Die Konten laufen dabei über den jeweiligen Anbieter.
- **Umfangreiche Open-Source-Server** wie [AdLoop](https://github.com/kLOsk/adloop) sind lokal und vielseitig, decken mehrere Plattformen ab und entwickeln sich schnell.

ads-pilot-mcp setzt bewusst auf weniger Umfang, auf Ruhe statt Tempo und auf Schutz vor Änderungen im falschen Konto.

## Texte zum Verwenden

**GitHub-Beschreibung (Englisch, eine Zeile)**

> Local MCP server for Google Ads with dry runs, accounts unlocked one by one and a change log.

**Mini-Intro für die README**

> **ads-pilot-mcp** lässt Claude in Google-Ads-Konten arbeiten, ohne die Weboberfläche zu bedienen: auswerten, Keywords und Anzeigen pausieren oder aktivieren, Keywords ergänzen, Gebote und Gebotsstrategien anpassen, Anzeigentexte überarbeiten, Conversion-Aktionen aufräumen.
>
> Gebaut für alle, die mehrere Kundenkonten betreuen. Jede Änderung startet als Probelauf mit altem und neuem Wert. Ausgeführt wird erst nach Bestätigung und nur in Konten, die Sie einzeln freigeschaltet haben. Was dort möglich ist, bestimmt Ihre Zugriffsebene bei Google Ads. Riskante Schritte fragen ein zweites Mal nach. Alles landet in einem Änderungsprotokoll. Löschen von Kampagnen, Anzeigen oder Keywords und die Abrechnung sind bewusst nicht möglich.
>
> Klein und lokal: Der Server läuft auf dem eigenen Rechner mit dem eigenen Google-Cloud-Projekt, und der Code ist schnell gelesen.
>
> Für reine Auswertungen empfiehlt sich auch Googles eigener [Google Ads MCP Server](https://github.com/googleads/google-ads-mcp).

## Lizenz und Geschäftsmodell

**Open Source unter AGPL-3.0, kommerzielle Lizenz auf Anfrage.**

- Agenturen, Berater und Inhouse-Teams nutzen ads-pilot kostenlos, für sich und ihre Kunden.
- Wer ein verändertes ads-pilot als Dienst im Netz anbietet, muss seine Änderungen offenlegen. Niemand kann daraus still einen geschlossenen Bezahldienst bauen.
- Für geschlossene Produkte oder gehostete Dienste gibt es eine kommerzielle Lizenz vom Urheber (Dual Licensing).
- Der Name „ads-pilot“ bleibt beim Urheber. Abwandlungen brauchen einen anderen Namen.

Vergleichbare Projekte nutzen fast alle MIT (Googles eigener Server: Apache 2.0). AdLoop etwa steht unter MIT und verdient mit einer gehosteten Cloud-Version. ads-pilot startet mit dem stärkeren Schutz und kann später noch lockern; umgekehrt geht das nicht.

## Offene Punkte

- README auf Englisch, mit deutscher Fassung der werblichen Texte.
- Vor der Veröffentlichung den Marktüberblick erneut prüfen, weil sich die Projekte schnell entwickeln.
- CLA-Text aufsetzen, bevor der erste Beitrag von außen angenommen wird.
- Kontakt für Anfragen zur kommerziellen Lizenz festlegen (Website oder E-Mail).
