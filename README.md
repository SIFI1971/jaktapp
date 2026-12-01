# Jakt – delt kart for jaktlaget

Én kodebase, to måter å bruke den på:

| | Android-app (`Jakt.apk`) | Nettversjon (iPhone og andre) |
|---|---|---|
| Posisjon med skjermen av | ✅ via bakgrunnstjeneste | ❌ skjermen må være på |
| Grensevarsel med skjermen av | ✅ telefonvarsel + vibrasjon | ❌ |
| Installering | Last ned APK fra GitHub | Åpne lenken, legg til på hjemskjermen |

Begge ser hverandre på samme kart og deler eiendommer, stier og meldinger.

**Funksjoner:** live posisjon på Kartverkets kart (topo, gråtone, flyfoto) · eiendommer hentet fra Kartverket med gårds- og bruksnummer eller ved å trykke på kartet · grensevarsel når du nærmer deg / går ut, med retning tilbake · varsel i enklaver (annen eiendom inne i jaktområdet) · varsel når kompisen går ut · hjortestier (brun stiplet) og jaktstier (orange), tegnet eller tatt opp mens du går · poster/tårn · avstandsmåling fra deg, en post eller kompisen, med ringer på 50–200 m · hurtigmeldinger med posisjon («Hjort sett», «Skudd løsnet», «Trenger hjelp!» …) · import av GeoJSON/KML/GPX · kart lagret rundt eiendommene for bruk uten dekning · alt kryptert med gruppekoden (AES-256-GCM).

## Legge inn jaktområdet

Jaktområdet er en liste med eiendommer. Det holder at én i laget legger dem inn, så får de andre dem automatisk.

1. Gå til **Område → + Legg til eiendom**
2. Skriv kommune, gårdsnummer og bruksnummer og trykk **Hent**. Har du ikke numrene, trykker du **Velg på kartet** og så på eiendommen (eller **+ Min posisjon** hvis du står på den)
3. Appen viser teigene og hvor store de er. Velg om **jordsameier** skal være med. Jaktretten i et jordsameie tilhører alle eierne sammen, så ta det med bare hvis avtalen deres gjelder det
4. Trykk **Legg til**. Gjenta for flere eiendommer
5. Fjern en eiendom med **✕** i listen. Den forsvinner da hos alle i laget

Grensene kommer fra Kartverket (matrikkelen) og blir forenklet med høyst 0,5–3 meter. Kartverket merker hvor sikre grensene er, og usikre (røde) grenser kan avvike fra den virkelige grensen. Du kan fortsatt tegne en egen grense under **Tegn → Egen grense**, eller importere en fil.

## Måle avstand

Trykk på linjalen øverst til høyre over kartknappene.

- Er du synlig på kartet, måles det fra deg. Trykk der du vil vite avstanden til, f.eks. kanten av et jorde. Avstand og retning vises nederst og oppdateres når du flytter deg
- Ringene viser 50, 100, 150 og 200 m fra startpunktet
- Trykk på en post eller på kompisen for å måle fra eller til dem. Måler du til kompisen, følger punktet ham når han går
- Trykk flere punkter for å måle en rute langs terrenget
- **Fra meg** gjør posisjonen din til startpunkt, **Angre** fjerner siste punkt og **Ferdig** lukker målingen

Avstanden er målt i kartet (vannrett), og avstand fra deg er ikke mer nøyaktig enn GPS-en. Unøyaktigheten vises når den er over 10 m.

## Legge den på GitHub (én gang)

1. Lag et nytt repo, f.eks. `jaktapp`, og last opp alt innholdet i denne mappen (også den skjulte `.github`-mappen).
   Enklest: `git remote add origin https://github.com/<bruker>/jaktapp.git && git push -u origin main`
2. **Settings → Pages → Source: GitHub Actions**
3. **Settings → Actions → General → Workflow permissions: Read and write** (så APK-en kan publiseres)
4. **Settings → Secrets and variables → Actions → New repository secret**: navn `JAKT_PASSORD`, verdi et langt passord du velger selv. Ta vare på det i passordbehandleren. Første bygg lager signeringsnøkkelen `android/app/jakt.p12` og låser den med dette passordet
5. Under **Actions** bygges to ting automatisk ved hver endring:
   - **Bygg Android-app** → APK-en havner under **Releases → «Jakt Android – siste versjon»**
   - **Publiser nettversjonen** → `https://<bruker>.github.io/jaktapp/`

> Hvis brukernavnet eller reponavnet ditt ikke er `sifi1971` / `jaktapp`, endre `WEB_URL` øverst i `www/app.js` (brukes i invitasjonslenken fra Android-appen).

## Installere på Android

1. Åpne **Releases** på GitHub på telefonen og last ned `Jakt.apk`
2. Åpne filen. Første gang må du tillate «Installer ukjente apper» for nettleseren
3. Start appen, skriv navn og trykk **Lag ny** for gruppekode
4. Gi tillatelser: **Posisjon** (velg *Tillat mens appen er i bruk* – bakgrunnstjenesten holder den i gang) og **Varsler**
5. **Viktig:** Innstillinger → Apper → Jakt → Batteri → **Ubegrenset / Ikke optimaliser**. Ellers kan Android stoppe sporingen etter en stund
6. Mens den sporer ser du et fast varsel «Jakt pågår». Slå av sporingen under **Mer → Spor posisjon** når jakta er over

Nye versjoner installeres oppå den gamle (samme signatur), og innstillinger og kart beholdes.

## iPhone (kompisen)

1. Åpne invitasjonslenken (**Mer → Kopier invitasjonslenke** i appen din) i Safari
2. Del → **Legg til på Hjem-skjerm**
3. Slå på **Mer → Hold skjermen på** under jakta, og ha med powerbank

En ekte iPhone-app med bakgrunnssporing kan lages fra samme kode senere, men krever Apple Developer-konto (ca. 1100 kr/år).

## Før dere drar ut
- **Mer → Last ned kart → Rundt eiendommene** (på wifi), på begge telefonene. Bare området rundt hver teig lastes ned, ikke alt mellom dem
- Sjekk at begge ser hverandre under **Lag**

## Teknisk
- `www/` – appen (HTML/JS), brukes både av nettversjonen og Android-appen
- Eiendommer hentes fra Kartverkets åpne API-er (`api.kartverket.no/eiendom/v1` og `kommuneinfo/v1`). De gir matrikkelnummer og grenser, ikke eiere. Jaktområdet lagres som `areas` (eiendommer med teiger og enklaver). `boundaries` holdes lik yttergrensene, så eldre versjoner av appen fortsatt ser grensene
- `android/` – Capacitor 8-prosjekt. Bakgrunns-GPS: `@capacitor-community/background-geolocation`, varsler: `@capacitor/local-notifications`
- `android/app/jakt.p12` – fast signeringsnøkkel, slik at nye versjoner kan installeres oppå den gamle. Den lages av GitHub Actions ved første bygg og er låst med secret `JAKT_PASSORD`, så den kan ikke brukes av andre selv om repoet er offentlig. Ikke slett eller bytt secreten eller nøkkelen; da må appen avinstalleres og installeres på nytt
- Deling via offentlig MQTT-server `broker.hivemq.com` (WebSocket). Innholdet er kryptert; serveren kan byttes under **Mer → Avansert** (f.eks. egen Mosquitto)
- Bygge lokalt: `npm ci && npx cap sync android && cd android && ./gradlew assembleRelease`. Uten `JAKT_PASSORD` blir APK-en signert med vanlig debug-nøkkel og kan ikke installeres oppå versjonen fra GitHub

Appen er et hjelpemiddel. Sjekk alltid grenser og skuddsektor selv. Kart © Kartverket, flyfoto © Esri.
