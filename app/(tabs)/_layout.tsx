import { Tabs } from 'expo-router';
import React from 'react';

export default function TabLayout() {
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        // The app uses its own in-app sidebar navigation, so hide the
        // default Expo tab bar (the white "Home" strip at the bottom).
        tabBarStyle: { display: 'none' },
      }}>
      <Tabs.Screen name='index' options={{ title: 'Home' }} />
    </Tabs>
  );
}
