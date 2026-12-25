require('dotenv').config();
const express = require('express');
const cors = require('cors');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static('public')); // Если у вас есть фронтенд в папке public

// Проверка работоспособности API (Health check)
app.get('/api/health', (req, res) => {
  res.status(200).json({ 
    status: 'OK', 
    project: 'viral-ai',
    timestamp: new Date().toISOString() 
  });
});

// Основной эндпоинт для работы с AI
app.post('/api/generate', async (req, res) => {
  try {
    const { prompt } = req.body;

    if (!prompt) {
      return res.status(400).json({ error: 'Поле prompt обязательно' });
    }

    // TODO: Подключите здесь ваш AI SDK (например, OpenAI, Gemini или Anthropic)
    // Пример с использованием переменной окружения process.env.AI_API_KEY
    
    const mockAiResponse = `Сгенерированный результат для: "${prompt}"`;

    res.status(200).json({ 
      success: true, 
      result: mockAiResponse 
    });

  } catch (error) {
    console.error('Ошибка при генерации:', error);
    res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
});

// Запуск сервера
app.listen(PORT, () => {
  console.log(`🚀 Сервер viral-ai запущен на http://localhost:${PORT}`);
});
