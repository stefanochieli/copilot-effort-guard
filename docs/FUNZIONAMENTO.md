# Come funziona

effort-guard è un osservatore: non blocca né modifica nulla. Conta quanti turni consecutivi l'agente "fatica" e, alla soglia, suggerisce di passare a un modello più forte o a più reasoning effort.

## Eventi usati

Copilot esegue lo script come hook, con il payload JSON su stdin.

| Evento CLI | Evento VS Code | Azione |
|---|---|---|
| `userPromptSubmitted` | `UserPromptSubmit` | Chiude il turno precedente, aggiorna la serie e il registro |
| `postToolUse` | `PostToolUse` | Valuta l'esito del tool; consegna l'avviso in sospeso |
| `postToolUseFailure`, `errorOccurred` | — | Segna il turno come faticoso |
| `agentStop`, `sessionEnd` | `Stop` | Chiude il turno aperto della sessione (nel cloud: stampa il riepilogo) |

L'evento è letto da `hook_event_name` quando c'è (VS Code), altrimenti dall'argomento nel file di configurazione (`prompt`, `tool`, `failure`, `stop`, `end`).

## Cos'è un turno faticoso

Un turno va da un prompt dell'utente a quando l'agente finisce di rispondere (o al prompt successivo, se `agentStop` non arriva). È faticoso se:

1. un tool fallisce (`resultType: "failure"`, `postToolUseFailure`, oppure `errorOccurred` con `errorContext` `tool_execution`: gli errori del modello, di sistema o di input non contano);
2. un comando shell di test/build (`npm test`, `ng test`, `mvn`, `gradle`, `pytest`, `go test`, `cargo`, `dotnet`, `make`, `tsc`…) stampa un fallimento anche con exit code 0 (`FAIL`, `N failing`, `BUILD FAILURE`…). Comandi come `cat build.log` o `grep FAIL` non contano;
3. lo stesso comando fallisce due volte nel turno (motivo registrato: `repeated_error`).

Un turno senza fallimenti azzera la serie.

## Avviso

Quando la serie raggiunge la soglia (default 3), una sola volta per serie:

1. l'hook del prompt salva l'avviso come "in sospeso" e lo scrive su stderr;
2. al primo evento di tool successivo viene emesso in JSON: `systemMessage` per l'utente e `hookSpecificOutput.additionalContext` per l'agente, con due testi diversi (alla persona effort e modello, all'agente passi che può fare da sé: rileggere il primo errore, cambiare approccio, al doppio della soglia fermarsi e chiedere), perché VS Code non accetta contesto dall'hook del prompt.

Il testo suggerisce di cambiare modello o aumentare l'effort; il cambio lo fai tu.

## Stato e privacy

Il registro (ultimi 500 turni: ora, esito, motivo, serie) e lo stato del turno sono in un file `state.json` locale. Nulla viene inviato all'esterno. Il comando salvato nello stato è una copia breve (200 caratteri) con i segreti oscurati (`ghp_…`, `password=…`, `--token x`, `Authorization: Bearer …`, JWT). Il dump opzionale `payloads.jsonl` contiene comandi e output dei tool, con la stessa oscuratura salvo `EFFORT_GUARD_DEBUG=raw`, ed è ruotato oltre 5 MB; l'oscuratura è per pattern, quindi non condividere il file senza controllarlo. Stato, log e dump sono leggibili solo dal tuo utente (permessi 700/600; su Windows valgono i permessi della cartella utente). Il controllo dei comandi di test lavora su token e su una coda limitata dell'output, senza espressioni regolari annidate: una riga lunghissima non può bloccare l'hook.

## Robustezza

Gli errori dello script finiscono su stderr e non interrompono mai l'agente. I nomi dei campi sono letti in modo tollerante (camelCase e snake_case) e un BOM all'inizio dello stdin è ignorato.

Lo stato è scritto in modo atomico (file temporaneo e rename) con un lock breve tra processi; un `state.json` illeggibile o di forma sbagliata viene spostato in `state.json.bad` e la valutazione riparte. Il `cwd` del payload, se è una cartella esistente, decide la cartella dello stato (altrimenti quella del processo).

## Struttura del codice

- `src/effort-guard.mjs`: transizioni di stato pure (`onTool`, `closeTurn`, `run`) e wrapper di I/O.
- `src/detect.mjs`: riconoscimento dei comandi di test e dei testi di fallimento.
- `src/report.mjs`: formattazione del report di `doctor`.
- `vscode-extension/`: voce nella status bar di VS Code che legge `state.json`.
- `scripts/install.mjs`: installazione utente/repository e disinstallazione.
- `tests/`: `npm test` (Node test runner).

## Limiti noti

Niente banda sopra il prompt, toast o slash command, e nessun dato su token e contesto: gli hook non li espongono. I campi del payload vanno ancora confermati su sessioni reali (vedi [TESTING.md](../TESTING.md)).
