const chat = new MireaChat({ target: document.getElementById('chat-root') });
chat.mount(); window._chat = chat;
document.querySelectorAll('[data-question]').forEach(button => {
  button.onclick = () => { chat.open(); if (!chat.isLoading) chat._sendMessage(button.dataset.question); };
});
