# Modules

Ajouter des modules dans la liste `modules` de `live.json` :

```json
"modules": [
  {
    "id": "supervision",
    "name": "Supervision",
    "description": "Surveillance des services",
    "children": [
      { "id": "serveur", "name": "Serveur" }
    ]
  }
]
```

Les identifiants doivent etre uniques et contenir uniquement des lettres minuscules, chiffres, tirets ou underscores. Supprimer un objet de la liste retire sa branche. Les champs `description`, `children` et `state` sont facultatifs ; `state` peut valoir `connected` ou `off`, selon le dernier etat connu dans le journal.

Le suivi des outils Copilot utilise les hooks personnels et le service local `openshorts-live-map.service`. Les appels identifies par leurs noms de toolkit Composio peuvent animer les modules correspondants pendant leur execution. Aucun argument ni resultat d'outil n'est enregistre. Un outil execute a l'interieur d'un script de workbench ne peut pas etre identifie individuellement par ces hooks.

Le collecteur ecoute uniquement sur `127.0.0.1:8766`. Le site GitHub Pages doit etre ouvert sur ce meme PC et le service doit fonctionner. Les etats de connexion du journal restent indicatifs et ne sont pas verifies automatiquement. OpenShorts suit le job identifie dans le journal ou dans le parametre `job` de l'URL ; la decouverte de tous les jobs n'est pas automatique.