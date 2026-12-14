'use strict';

// Show OAuth error from URL query param, then clean the URL
const _params = new URLSearchParams(window.location.search);
const _error  = _params.get('error');
if (_error) {
  const _messages = {
    not_configured:      'Discord auth is not configured on this server.',
    invalid_state:       'Security check failed. Please try signing in again.',
    invalid_code:        'Invalid authorisation code. Please try again.',
    token_failed:        'Could not exchange Discord token. Please try again.',
    token_missing:       'Discord did not return a token. Please try again.',
    user_fetch_failed:   'Could not retrieve your Discord profile.',
    not_in_guild:        'You must be a member of the authorised Discord server.',
    missing_role:        'You do not have the required role to access this portal.',
    member_fetch_failed: 'Could not verify your server membership. Please try again.',
    session_error:       'Session error. Please try signing in again.',
    internal_error:      'An internal error occurred. Please try again.',
    access_denied:       'Access was denied. Authorise the app to continue.',
  };
  const _el = document.getElementById('loginError');
  _el.textContent = Object.hasOwn(_messages, _error) ? _messages[_error] : 'Sign-in failed. Please try again.';
  _el.hidden = false;
  window.history.replaceState({}, '', '/staff/login');
}
