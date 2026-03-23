/**
 * Meta AI Chat Automation – n8n | Settings Script
 */

document.addEventListener('DOMContentLoaded', () => {
  const successKeyword = document.getElementById('successKeyword');
  const settingsDelay = document.getElementById('settingsDelay');
  const settingsAutoMode = document.getElementById('settingsAutoMode');
  const requiredSuccessCount = document.getElementById('requiredSuccessCount');
  const btnSave = document.getElementById('btnSave');
  const saveStatus = document.getElementById('saveStatus');

  // Load saved settings
  chrome.storage.sync.get(
    ['successKeyword', 'delay', 'autoMode', 'requiredSuccessCount'],
    (data) => {
      if (data.successKeyword) {
        const normalizedKeyword = data.successKeyword.trim().toLowerCase();
        successKeyword.value = normalizedKeyword === 'successfully'
          ? 'node executed successfully'
          : data.successKeyword;
      }
      if (data.delay) settingsDelay.value = data.delay;
      if (data.autoMode !== undefined) settingsAutoMode.checked = data.autoMode;
      if (data.requiredSuccessCount) requiredSuccessCount.value = data.requiredSuccessCount;
    }
  );

  // Save
  btnSave.addEventListener('click', () => {
    chrome.storage.sync.set(
      {
        successKeyword: successKeyword.value.trim() || 'node executed successfully',
        delay: parseInt(settingsDelay.value, 10) || 3,
        autoMode: settingsAutoMode.checked,
        requiredSuccessCount: parseInt(requiredSuccessCount.value, 10) || 2,
      },
      () => {
        saveStatus.classList.add('visible');
        setTimeout(() => saveStatus.classList.remove('visible'), 2000);
      }
    );
  });
});
