import { createContext, useContext, useEffect, useState } from 'react';
import { apiRequest } from '../services/api.js';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [authChecked, setAuthChecked] = useState(false);

  useEffect(() => {
    apiRequest('/api/auth/me')
      .then((data) => setUser(data.user || null))
      .catch(() => setUser(null))
      .finally(() => setAuthChecked(true));
  }, []);

  async function login({ email, password, rememberMe = false }) {
    const data = await apiRequest('/api/auth/login', {
      method: 'POST',
      body: { email, password, rememberMe },
    });
    setUser(data.user);
    return data.user;
  }

  async function register({ email, password }) {
    const data = await apiRequest('/api/auth/register', {
      method: 'POST',
      body: { email, password },
    });
    setUser(data.user);
    return data.user;
  }

  async function demoLogin(email) {
    const data = await apiRequest('/api/auth/demo-token', {
      method: 'POST',
      body: { email },
    });
    setUser(data.user);
    return data.user;
  }

  async function logout() {
    await apiRequest('/api/auth/logout', { method: 'POST' }).catch(() => {});
    setUser(null);
  }

  return (
    <AuthContext.Provider
      value={{ user, authChecked, login, register, demoLogin, logout }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside an AuthProvider');
  }
  return ctx;
}
