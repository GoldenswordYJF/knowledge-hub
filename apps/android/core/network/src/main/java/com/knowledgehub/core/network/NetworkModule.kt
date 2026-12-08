package com.knowledgehub.core.network

import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.components.SingletonComponent
import okhttp3.OkHttpClient
import okhttp3.logging.HttpLoggingInterceptor
import javax.inject.Singleton

@Module
@InstallIn(SingletonComponent::class)
object NetworkModule {
    @Provides
    @Singleton
    @RawClient
    fun rawClient(factory: NetworkFactory): OkHttpClient =
        factory.baseClient().newBuilder()
            .addInterceptor(
                HttpLoggingInterceptor().apply {
                    level = HttpLoggingInterceptor.Level.BASIC
                    redactHeader("Authorization")
                }
            )
            .build()

    @Provides
    @Singleton
    @RawApi
    fun rawApi(factory: NetworkFactory, @RawClient client: OkHttpClient): KhApi = factory.createApi(client)
}
