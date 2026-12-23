# Setup

## Requisiti

- Node >= 20 nel PATH (`node --version`), sia per il terminale sia per VS Code.
- Copilot CLI recente e/o VS Code con gli agent hooks (anteprima). Sul Copilot aziendale gli hook possono essere disattivati da una policy dell'organizzazione.

## Installazione globale (utente) — CLI e VS Code

```
git clone https://github.com/stefanochieli/copilot-effort-guard
cd copilot-effort-guard
node scripts/install.mjs --user
```

Cosa fa: copia i moduli di `src/` in `~/.copilot/effort-guard/` e scrive `~/.copilot/hooks/effort-guard.json`, con il percorso assoluto dello script (su Windows `%USERPROFILE%\.copilot\...`). Vale per tutti i progetti. Lo stato non finisce nei repository: sta in `~/.copilot/effort-guard/state/<cartella>`, una cartella per ogni directory di lavoro.

Poi:

1. **Copilot CLI**: riavvia la CLI (`copilot`). Gli hook utente di `~/.copilot/hooks/*.json` vengono letti all'avvio.
2. **VS Code**: ricarica la finestra (*Developer: Reload Window*) e usa la chat in modalità agente. Se gli hook utente non vengono caricati, aggiungi la cartella nelle impostazioni (il nome esatto va controllato nella pagina *Agent hooks* di VS Code; di solito `chat.hookFilesLocations`) oppure usa l'installazione per repository qui sotto.
3. Verifica: `node ~/.copilot/effort-guard/effort-guard.mjs doctor` e, in VS Code, *Developer: Show Agent Debug Logs* per vedere se l'hook è stato eseguito.

Disinstallazione: `node scripts/install.mjs --user --uninstall` toglie il codice e il file hook e **lascia** `state/` ed `events.log` (cancella a mano `~/.copilot/effort-guard/` per eliminare anche la cronologia). Non tenere gli hook sia in `~/.copilot/hooks` sia in `.github/hooks` di uno stesso repo: girerebbero due volte per evento (l'installer avvisa; il secondo prompt identico viene comunque scartato).

## Installazione per repository (team)

```
node scripts/install.mjs /percorso/del/repo
```

Crea `.effort-guard-hooks/` e `.github/hooks/effort-guard.json` nel repository: committali e il team li riceve col normale `git pull`. Lo stato locale è in `.effort-guard/`: l'installer lo aggiunge al `.gitignore` del repo (con `--no-gitignore` non lo fa). Le estensioni per VS Code e IntelliJ leggono anche lo stato in `.effort-guard/` della cartella aperta.

## Configurazione

Variabili d'ambiente (nel profilo della shell o nelle impostazioni dell'ambiente di VS Code):

| Variabile | Default | Effetto |
|---|---|---|
| `EFFORT_GUARD_THRESHOLD` | `3` | Turni faticosi consecutivi prima dell'avviso |
| `EFFORT_GUARD_CALM` | `8` | Turni con codice modificato e test verdi, senza turni faticosi in mezzo, dopo i quali suggerisce un modello più leggero (task probabilmente semplice) |
| `EFFORT_GUARD_DIR` | vedi sopra | Cartella dello stato |
| `EFFORT_GUARD_DEBUG` | spento | Con `1` salva i payload in `payloads.jsonl` con i segreti oscurati; con `raw` senza oscuramento |

## Comandi utili

```
node ~/.copilot/effort-guard/effort-guard.mjs doctor     # configurazione e riepilogo
node ~/.copilot/effort-guard/effort-guard.mjs summary    # riepilogo dei turni
node ~/.copilot/effort-guard/effort-guard.mjs selftest   # prova locale senza Copilot
node ~/.copilot/effort-guard/effort-guard.mjs reset      # azzera le serie dopo aver cambiato modello o thinking
```

## Aggiornare

Con l'estensione VS Code non serve fare niente: quando il Marketplace la aggiorna, all'avvio successivo anche gli hook per utente passano alla stessa versione (impostazione `effortGuard.autoUpdateHooks`, attiva di default). VS Code chiede di ricaricare la finestra solo se cambia il file degli hook, e in quel caso va riavviata anche la Copilot CLI. Una copia installata più nuova dell'estensione non viene toccata.

Anche il plugin IntelliJ aggiorna da solo la copia per utente. Senza estensione né plugin: `git pull` nel clone e ripeti `node scripts/install.mjs --user`, che sovrascrive i file installati. Gli hook per la cloud agent in un repository non si aggiornano da soli: vanno rigenerati con `install.mjs <repo> --cloud` e committati.

## Verificare che sia attivo

Copilot non permette a un hook di disegnare una barra o una notifica, quindi non c'è nulla di visibile finché non scatta l'avviso. Per vedere che gli hook girano:

```
node ~/.copilot/effort-guard/effort-guard.mjs doctor   # file hook trovato, ultime chiamate, stato di ogni progetto
node ~/.copilot/effort-guard/effort-guard.mjs status   # barra colorata + stato della cartella corrente
node ~/.copilot/effort-guard/effort-guard.mjs watch    # barra colorata live + eventi, da tenere in un secondo terminale (la Copilot CLI non lascia disegnare dentro la sua finestra)
```

Ogni chiamata di un hook aggiunge una riga a `~/.copilot/effort-guard/events.log` (ora, evento, nome del tool, cartella; mai il contenuto), e anche gli avvisi (`WARNING`) finiscono lì. `doctor` mostra tutti i progetti, non solo la cartella da cui lo lanci: lo stato è per directory di lavoro, quindi lanciato dal repo di effort-guard non vede la tua sessione su un altro progetto.

## Più sessioni in parallelo

`events.log` e `doctor` indicano per ogni chiamata la **sorgente** (`vscode-chat` = chat agente di VS Code, `cli` = Copilot CLI, `cli@vscode` = CLI in un terminale di VS Code) e un **id di sessione**: quello del payload se c'è (VS Code), altrimenti l'id della scheda del terminale (`t-...`, da `WT_SESSION`). Con `-` il payload non aveva alcun id. Lo stato resta per cartella di lavoro: due sessioni nella stessa cartella condividono la serie di turni faticosi.

## Indicatore nella status bar di VS Code

Per avere un indicatore sempre visibile (barra `▰▱▱ 1/3` che cambia colore, pannello laterale con barra grande e cronologia dei turni, notifica alla soglia che dice se alzare il thinking, passare a un modello più forte o scendere se il task è facile) c'è l'estensione in [`vscode-extension/`](../vscode-extension/README.md): legge lo stato scritto dagli hook, quindi copre sia la chat agente sia la Copilot CLI nel terminale di VS Code. Va installata dopo gli hook.

## Problemi comuni

- **`doctor` dice "no hook call recorded yet"**: riavvia Copilot CLI (gli hook si leggono all'avvio, una sessione già aperta non li vede), manda un prompt che faccia usare un tool e ripeti `doctor`. Se resta vuoto, la CLI non carica `~/.copilot/hooks` (versione, `COPILOT_HOME`, policy): lancia `copilot` con `COPILOT_HOME` impostato come in `doctor` e controlla la versione.
- **`doctor` resta vuoto anche dopo il riavvio**: prova a registrare gli stessi comandi come hook inline in `~/.copilot/config.json` (stessi eventi e stessi comandi di `~/.copilot/hooks/effort-guard.json`). È un ripiego non ancora verificato su una CLI reale: se funziona, segnalalo.
- **Gli hook girano ma non vedi l'avviso**: secondo la documentazione GitHub l'output degli hook `userPromptSubmitted` definiti in file viene ignorato dalla CLI, e non è chiaro dove finisca stderr. L'avviso è comunque in `events.log` e in `watch`.
- **Turni registrati ma nessun avviso visibile**: il client non mostra stderr o `additionalContext`; l'avviso resta nel riepilogo.
- **Falsi positivi**: alza la soglia del progetto (`.effort-guard.json`, o *Thresholds…* nel pannello delle estensioni) oppure `EFFORT_GUARD_THRESHOLD`.
- **Verifica dei payload reali**: vedi [TESTING.md](../TESTING.md).

## Plugin per IntelliJ e gli altri IDE JetBrains

Lo stesso indicatore esiste come plugin per IntelliJ IDEA (e per gli altri IDE basati sulla IntelliJ Platform, versione 2024.2 o successiva): voce nella status bar, tool window *Effort Guard* con barra, cronologia, consiglio e sessioni, pulsante *Reset* e notifiche. Legge lo stesso stato degli hook e li contiene: si installano e si aggiornano dal plugin (vedi [`intellij-plugin/`](../intellij-plugin/README.md)), oppure con `node scripts/install.mjs --user`.
