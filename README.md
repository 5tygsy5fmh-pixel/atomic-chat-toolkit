# Atomic Chat Toolkit

Набор утилит для [Atomic Chat](https://github.com/AtomicBot-ai/Atomic-Chat) — бесплатного локального AI-приложения: диагностика и ремонт типичных ошибок, а также перенос всего хозяйства (локальные модели, чаты, API-ключи) между провайдерами — например, из Atomic Chat в Ollama или на другой компьютер.

Одна команда, ноль зависимостей — нужен только **Node.js 18+**.

## Что умеет

| Команда | Что делает |
| --- | --- |
| `node bin/atct.mjs where` | показывает, где лежат данные Atomic Chat на этой машине |
| `node bin/atct.mjs doctor` | проверяет установку: конфиги, зависшие локи, сервер на `:1337`, оборванные загрузки, целостность моделей, хранилище ключей, место на диске, свежие ошибки в логах |
| `node bin/atct.mjs doctor --fix` | делает безопасный ремонт: бэкапит и убирает битые JSON, зависший `instance.lock`, мусор от оборванных загрузок (`.tmp`/`.url`), всегда спрашивает перед каждым шагом |
| `node bin/atct.mjs export` | переносимый бандл: чаты, список моделей, облачные провайдеры и их ключи (`--copy-models` добавляет сами файлы моделей) |
| `node bin/atct.mjs import <папка-бандла>` | восстанавливает бандл в этот Atomic Chat: чаты, модели (пути в `model.yml` сами пересчитываются под новую `<data>`), ключи объединяются, а не затираются |
| `node bin/atct.mjs ollama` | переносит каждую локальную GGUF-модель в Ollama (`ollama create`), чаты и ключи — в экспорт-бандл рядом |
| `node bin/atct.mjs lan` | печатает адреса, которые можно вписать в телефонные приложения (Serval, Happier, FreeMilk и любые OpenAI-совместимые клиенты) |

## Быстрый старт

```bash
git clone https://github.com/5tygsy5fmh-pixel/atomic-chat-toolkit
cd atomic-chat-toolkit

# 1. Найти проблему
node bin/atct.mjs doctor

# 2. Починить то, что нашлось (каждый шаг с бэкапом и подтверждением)
node bin/atct.mjs doctor --fix

# 3. Перенести всё в Ollama
node bin/atct.mjs ollama
```

Пути приложение ищет так же, как само Atomic Chat: `%APPDATA%\chat.atomic.app\settings.json` (или старая папка `Atomic-Chat`) → `data_folder` из него → `C:\Users\<вы>\AppData\Roaming\Atomic Chat\data`. Можно переопределить: `--data-folder "C:\путь\к\data"` или переменной `ATOMIC_CORE_DATA_FOLDER`.

## Миграция Atomic Chat → Ollama, шаг за шагом

1. Закройте Atomic Chat (чтобы ничего не писалось параллельно).
2. Установите [Ollama](https://ollama.com/download), если ещё нет.
3. `node bin/atct.mjs ollama` — каждая модель вида `llamacpp/models/<id>/model.gguf` станет моделью Ollama с тем же именем (`glm-4.1v-9b-thinking`, `llama3.3-8b-thinking-heretic…`).
4. Модели MLX / managed-движков (TensorRT-LLM и др.) GGUF не являются — Ollama их не читает. Для них скачайте GGUF-эквивалент через `ollama pull`.
5. Чаты и облачные ключи попадают в папку `atomic-chat-export-<дата>`: `chats/`, `models.json`, `providers.json` (**в нём живые API-ключи — не публикуйте его**).

## Как подключить телефон (Serval, Happier, FreeMilk и др.)

Atomic Chat поднимает OpenAI-совместимый сервер на `http://localhost:1337/v1` — телефонные приложения говорят на том же протоколе:

1. В Atomic Chat: Settings → сервер → host `0.0.0.0` (иначе он доступен только самому компьютеру).
2. `node bin/atct.mjs lan` — утилита напечатает `http://<ваш-IP>:1337/v1`.
3. В приложении на телефоне выберите провайдер «Custom endpoint / OpenAI-compatible», введите этот адрес. Ключ не нужен, если сервер без пароля.
4. Ollama для телефона: запустите с `OLLAMA_HOST=0.0.0.0`, адрес `http://<ваш-IP>:11434/v1`.

Обе машины должны быть в одной Wi-Fi-сети.

## Как это устроено

```
bin/atct.mjs          CLI: where · doctor · export · import · ollama · lan
src/lib/paths.mjs     поиск папки данных — порт логики самого приложения
src/lib/models.mjs    реестр моделей (llamacpp / mlx / managed), разбор model.yml, GGUF-магия
src/lib/doctor.mjs    проверки и безопасные ремонты
src/lib/chats.mjs     поиск и экспорт/импорт чатов
src/lib/migrate.mjs   экспорт-бандл и импорт в другой Atomic Chat
src/lib/ollama.mjs    миграция GGUF-моделей в Ollama
src/lib/util.mjs      ходьба по диску, JSON, subprocess'ы, LAN-адреса
```

Формат данных и пути сверены с исходниками [atomic-chat-core](https://github.com/AtomicBot-ai/atomic-chat-core) (`src/config/{paths,data-folder}.ts`) — ничего не выдумано.

## Безопасность

- Каждый ремонт делает бэкап-копию файла рядом с оригиналом (`*.corrupt-*.bak`).
- `doctor --fix` ничего не удаляет из моделей: оборванные загрузки `.part`/`.unfinished` остаются (загрузка их продолжит), убираются только `.tmp` и осиротевшие `.url`.
- `providers.json` и `credentials.json` содержат API-ключи. Никогда не выкладывайте их и бандлы с ними.

## Известные ограничения

- Чаты ищутся по известным папкам (`threads`, `chats`, `conversations`) и, если их нет, по содержимому JSON — формат чата Atomic Chat меняется между версиями, и утилита переносит файлы как есть, без конвертации схемы.
- Разбитые на шарды GGUF передаются первым шардом — `llama.cpp` и Ollama сами подхватывают остальные.

## Лицензия

MIT
