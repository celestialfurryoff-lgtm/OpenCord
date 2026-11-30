# OpenCord

Plugin Vencord (desktop) qui fait répondre un agent **OpenCode local** à ta place dans les DM Discord 1:1.

## Ce que fait le plugin

- Ajoute un bouton **étoile** à droite de la barre de saisie, **uniquement dans les DM** (pas de bouton dans les salons ni les groupes).
- Clic sur l'étoile → menu `Start with context` / `Start without context`.
  - **Avec contexte** : récupère les 150 derniers messages texte du DM (sans fichiers, images, stickers, messages système, bots, doublons ni réactions courtes), avec auteur et heure, puis demande au modèle d'imiter ce style.
  - **Sans contexte** : réponse courte et naturelle, comme un SMS.
- La session OpenCode est ouverte dès le démarrage ; l'agent **suit le DM actuellement ouvert** (changement détecté via `CHANNEL_SELECT`). Tant qu'il est actif, les réponses partent dans le DM où le message est reçu, sans clic supplémentaire. L'étoile reste pleine dans le DM ouvert.
- **Ctrl+J** (ou Cmd+J) arrête l'agent, vide la file et interrompt la session OpenCode.
- **Ctrl+N** (ou Cmd+N) ouvre les logs du plugin (400 dernières entrées).
- Au premier message que le plugin tente d'envoyer, une fenêtre demande comment procéder : toujours envoyer, insérer dans la barre, demander à chaque fois ou ignorer.

## Connexion à OpenCode

Aucun login n'est demandé. Le code natif lit les identifiants du service local déjà enregistré dans :

```
C:\Users\<toi>\.local\state\opencode\service.json
```

Vérifie que le service tourne avec :

```sh
opencode service status
```

Le mot de passe ne quitte jamais le processus principal de Vencord ; le renderer Discord ne voit que le texte des réponses.

> ℹ️ Le plugin détecte automatiquement la session créée par l'app OpenCode (agent `build`, sans `permissions` de service) et l'utilise pour générer : la réponse passe donc par le quota de l'app, pas par la clé publique du service. `CTRL+J` interrompt aussi cette session OpenCode partagée. Si aucune session de l'app n'est visible, le plugin retombe sur une session créée par le service, qui utilise la clé publique gratuite et peut renvoyer `Free usage limit reached`.

## Installation

Ce dossier est une source de plugin, il n'est pas chargé depuis `Documents` tel quel.

1. Copie (ou lie) ce dossier dans la source Vencord :

   ```
   <ton Vencord>\src\userplugins\opencord.desktop\
   ```

   Le suffixe `.desktop` est important : il active `native.ts`.

2. Rebuild Vencord, puis **quitte complètement Discord** et relance-le (les plugins natifs ne sont chargés qu'au démarrage).

3. Dans `Paramètres utilisateur → Vencord → Plugins`, active **OpenCord**.

### Agent optionnel

Copie `discord-reply.md` vers :

```
C:\Users\<toi>\.config\opencode\agents\discord-reply.md
```

Le plugin détecte automatiquement sa présence via `/api/agent`. Sans ce fichier, il utilise l'agent par défaut avec des permissions qui interdisent tous les outils. Les consignes de style sont envoyées dans le prompt dans les deux cas.

## Réglages

- **Comment envoyer les réponses générées** : `Envoyer automatiquement` (défaut, aucune action requise), `Demander au premier message`, ou `Insérer dans la barre de saisie`.

> ⚠️ Le mode « Envoyer automatiquement » publie avec **ton** compte Discord. Choisis-le en connaissance de cause.

## Dépannage

- `OpenCord : …` avec un message d'erreur → le toast affiche le motif renvoyé par OpenCode (service arrêté, quota atteint, modèle indisponible…). Lance `opencode service status` si besoin.
- Bouton absent → tu es dans un salon ou un groupe, ou le plugin n'est pas chargé (rebuild + redémarrage complet).
- Aucune réponse → vérifie qu'un modèle est configuré et que le quota OpenCode n'est pas épuisé.
- `Free usage limit reached` → le plugin n'a pas trouvé de session app OpenCode utilisable et utilise la clé publique du service. Garde une session OpenCode ouverte et relance Discord ; sinon connecte un compte/clé au service puis `opencode service restart`.
